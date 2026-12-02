'use strict';
// Управление движком (llama-server или любой OpenAI-совместимый сервер).
// Два режима:
//   'wsl'    — реальный сервер в WSL2 через существующий скрипт (по умолчанию, продакшн).
//   'local'  — команда, запущенная напрямую из проекта (тесты/mock).
// Состояние локального режима: data/engine-state.json { mode, pid, host, port, log, startedAt }.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const net = require('./net');
const ollama = require('./ollama');

function eng() { return config.getConfig().engine; }
function root() { return config.ROOT; }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ---------- состояние (локальный режим / переключение режима) ----------
function stateFile() { return path.join(root(), 'data', 'engine-state.json'); }
function readState() {
  try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch (e) { return { mode: 'wsl' }; }
}
function writeState(st) {
  try {
    fs.mkdirSync(path.join(root(), 'data'), { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify(st, null, 2));
  } catch (e) { console.error('engine: writeState:', e); }
}
function currentMode() { return ollama.enabled(eng()) ? 'ollama' : eng().localGguf ? 'local' : readState().mode || 'wsl'; }
function setMode(mode) {
  const st = readState();
  st.mode = mode;
  if (mode === 'wsl') { delete st.pid; delete st.host; delete st.port; delete st.log; delete st.command; }
  writeState(st);
  return st;
}
let ggufChild;
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return false; } }

// ---------- WSL ----------
// D:\LokalAI -> /mnt/d/LokalAI
function wslProjectRoot() {
  const winRoot = root();
  const m = winRoot.match(/^([A-Za-z]):[\\/]?(.*)$/);
  let wsl;
  if (m) {
    const drive = m[1].toLowerCase();
    const rest = m[2].replace(/\\/g, '/').replace(/^\//, '');
    wsl = `/mnt/${drive}/${rest}`;
  } else {
    wsl = winRoot.replace(/\\/g, '/');
  }
  return wsl.replace(/\/+$/, '');
}

// Запустить команду в WSL-дистрибутиве, вернуть {ok, code, stdout, stderr}.
function wslShell(command, { timeoutMs = 120000 } = {}) {
  const distro = eng().distro;
  const args = ['-d', distro, '--', 'bash', '-lc', command];
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (obj) => {
      if (!settled) { settled = true; resolve(obj); }
    };
    let p;
    try {
      p = spawn('wsl', args, { shell: false });
    } catch (e) {
      return done({ ok: false, error: String(e) });
    }
    const timer = setTimeout(() => {
      try { p.kill(); } catch (e) { /* ignore */ }
      done({ ok: false, error: 'timeout', stdout, stderr });
    }, timeoutMs);
    p.stdout.on('data', (d) => (stdout += d.toString()));
    p.stderr.on('data', (d) => (stderr += d.toString()));
    p.on('error', (e) => {
      clearTimeout(timer);
      done({ ok: false, error: String(e), stdout, stderr });
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      done({ ok: code === 0, code, stdout, stderr });
    });
  });
}

// ---------- API / статус ----------
function apiHostPort() {
  const e = eng();
  const st = readState();
  if (!e.localGguf && !ollama.enabled(e) && st.mode === 'local' && st.port) return { host: st.host || '127.0.0.1', port: st.port };
  return { host: e.host, port: e.port };
}
function apiBase() {
  const { host, port } = apiHostPort();
  return `http://${host}:${port}`;
}

async function health() {
  try {
    if (ollama.enabled(eng())) { await ollama.tags(eng()); return true; }
    const r = await net.httpJson('GET', `${apiBase()}/health`, { timeoutMs: 4000 });
    return !!(r.data && r.data.status === 'ok');
  } catch (e) { return false; }
}

async function status() {
  const { host, port } = apiHostPort();
  const e = eng();
  if (ollama.enabled(e)) {
    const models = await ollama.tags(e).catch(() => null);
    const model = models?.includes(e.modelId) ? e.modelId : null;
    return { running: models !== null, modelLoaded: !!model, ok: !!model, model, models: models || [],
      ctx: e.contextSize || null, host, port, pid: null, mode: 'ollama' };
  }
  const running = await health();
  let model = null;
  let ctx = null;
  let ok = running;
  if (running) {
    try {
      const r = await net.httpJson('GET', `${apiBase()}/v1/models`, {
        headers: { Authorization: `Bearer ${e.apiKey}` },
        timeoutMs: 6000,
      });
      const d = r.data && r.data.data && r.data.data[0];
      if (d) {
        model = d.id || (r.data.models && r.data.models[0] && r.data.models[0].id) || null;
        ctx = d.meta && d.meta.n_ctx;
      } else {
        ok = false;
      }
    } catch (err) {
      ok = false;
    }
  }
  let pid = null;
  const st = readState();
  if (st.mode === 'local') {
    if (st.pid && pidAlive(st.pid)) pid = st.pid;
  } else {
    try {
      const pidFile = path.join(root(), e.pidFile || 'data/llama-server.pid');
      pid = fs.readFileSync(pidFile, 'utf8').trim() || null;
    } catch (err) { /* нет pidfile */ }
  }
  return { running, modelLoaded: !!model, ok, model, ctx, host, port, pid, mode: e.localGguf ? 'local' : st.mode || 'wsl' };
}

async function waitForReady(timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const s = await status();
    if (s.running && s.modelLoaded) return s;
    await sleep(2000);
  }
  return status();
}

// ---------- LOCAL-режим (тесты/mock) ----------
async function startLocal(opts = {}) {
  const e = eng();
  const st = readState();
  const selection = e.localGguf;
  const command = opts.command || st.command || e.localCommand;
  const host = selection ? e.host : opts.host || st.host || '127.0.0.1';
  const port = selection ? e.port : opts.port || st.port || e.port;
  const cur = await status();
  if (selection && cur.running && (!st.gguf || st.gguf !== selection.model || !st.pid || !pidAlive(st.pid))) {
    throw new Error('Порт выбранного llama-server уже занят. Завершите другое приложение, использующее порт ' + port);
  }
  if (cur.running && cur.modelLoaded && !opts.force) return { started: false, reused: true, status: cur };
  if (!selection && !command) throw new Error('engine: не задана команда (engine.localCommand)');
  const st0 = st;
  if (st0.pid && (!selection || ggufChild?.pid === st0.pid) && pidAlive(st0.pid)) {
    try { process.kill(st0.pid, 'SIGTERM'); } catch (err) { /* ignore */ }
  }
  const logFile = path.join(root(), 'data', 'local-server.log');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const argv = selection ? require('./local-gguf').argv(selection) : command.split(/\s+/).filter(Boolean);
  const logFd = fs.openSync(logFile, 'a');
  // На Windows spawn без shell не резолвит node.exe из PATH — подменяем на текущий runtime.
  if (/^node(\.exe)?$/i.test(argv[0])) argv[0] = process.execPath;
  let child;
  try { child = spawn(argv[0], argv.slice(1), { cwd: selection ? path.dirname(argv[0]) : root(), stdio: ['ignore', logFd, logFd], detached: true }); }
  finally { fs.closeSync(logFd); }
  if (selection) {
    ggufChild = child;
    child.once('exit', () => { if (ggufChild === child) ggufChild = null; });
  }
  child.unref();
  child.on('error', (e) => {
    console.error('engine: startLocal child error:', e);
  });
  writeState({ mode: 'local', pid: child.pid, host, port, command, gguf: selection?.model, log: logFile, startedAt: Date.now() });
  if (selection) {
    const deadline = Date.now() + (e.readyTimeoutSec || 300) * 1000;
    while (Date.now() < deadline && ggufChild === child && child.pid && child.exitCode === null) {
      const current = await status();
      if (current.model === path.basename(selection.model, path.extname(selection.model))) {
        return { started: true, pid: child.pid, status: current };
      }
      await sleep(600);
    }
    if (ggufChild === child) stopOwnedGguf();
    throw new Error('llama-server не загрузил выбранный GGUF. Проверьте data/local-server.log');
  }
  const s = await waitForReady((e.readyTimeoutSec || 300) * 1000);
  return { started: true, reused: false, pid: child.pid, status: s };
}

async function stopLocal() {
  const st = readState();
  const selection = eng().localGguf;
  if (selection && (st.gguf !== selection.model || !st.pid || !pidAlive(st.pid))) return { stopped: true };
  if (selection && ggufChild?.pid !== st.pid) {
    throw new Error('Для завершения этого llama-server закройте его вручную.');
  }
  if (st.pid && pidAlive(st.pid)) {
    try { process.kill(st.pid, 'SIGTERM'); } catch (e) { /* ignore */ }
  }
  writeState({ ...st, pid: null, stoppedAt: Date.now() });
  const startWait = Date.now();
  while (Date.now() - startWait < 15000) {
    const s = await status();
    if (!s.running) return { stopped: true, status: s };
    await sleep(1000);
  }
  return { stopped: false, status: await status() };
}

// ---------- WSL-режим (реальный сервер) ----------
async function startWsl({ force = false } = {}) {
  const e = eng();
  const cur = await status();
  if (cur.running && cur.modelLoaded && !force) return { started: false, reused: true, status: cur };
  const wslRoot = wslProjectRoot();
  const log = `${wslRoot}/${(e.logPath || 'data/llama-server.log').replace(/[\\/]/g, '/')}`;
  const pidFile = `${wslRoot}/${(e.pidFile || 'data/llama-server.pid').replace(/[\\/]/g, '/')}`;
  const ctxExport = e.forceContext ? `export PI2_CTX="${e.contextSize}";` : '';
  const cmd = [
    `export PI2_LLAMA_SERVER_BIN="${e.serverBin}"`,
    `export PI2_LLAMA_MODEL="${e.model}"`,
    `export PI2_DRAFT_VOCAB="${e.draftVocab}"`,
    ctxExport,
    `rm -f "${pidFile}"`,
    `nohup "${e.launchScript}" > "${log}" 2>&1 &`,
    `echo $! > "${pidFile}"`,
    `echo LAUNCHED_PID=$(cat "${pidFile}")`,
  ].join(' ; ');
  const launched = await wslShell(cmd, { timeoutMs: 60000 });
  writeState({ mode: 'wsl', startedAt: Date.now() });
  const st = await waitForReady((e.readyTimeoutSec || 300) * 1000);
  return { started: true, reused: false, launched, status: st };
}

async function stopWsl() {
  const e = eng();
  const wslRoot = wslProjectRoot();
  const pidFile = `${wslRoot}/${(e.pidFile || 'data/llama-server.pid').replace(/[\\/]/g, '/')}`;
  const modelArg = e.model;
  const cmd = [
    `PID=$(cat "${pidFile}" 2>/dev/null || true)`,
    `if [ -n "$PID" ]; then kill -TERM "$PID" 2>/dev/null || true; fi`,
    `pkill -f "[l]lama-server --model ${modelArg}" 2>/dev/null || true`,
    `sleep 2`,
    `if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then kill -KILL "$PID" 2>/dev/null || true; fi`,
    `rm -f "${pidFile}"`,
  ].join(' ; ');
  const killed = await wslShell(cmd, { timeoutMs: 60000 });
  writeState({ mode: 'wsl' });
  const startWait = Date.now();
  while (Date.now() - startWait < 30000) {
    const s = await status();
    if (!s.running) return { stopped: true, killed, status: s };
    await sleep(1500);
  }
  return { stopped: false, killed, status: await status() };
}

// ---------- единый интерфейс ----------
async function start(opts = {}) {
  if (currentMode() === 'ollama') {
    await ollama.docker(eng(), 'start');
    const deadline = Date.now() + 45000;
    do {
      const result = await status();
      if (result.running) return { started: true, status: result };
      await sleep(1000);
    } while (Date.now() < deadline);
    throw new Error('Контейнер запущен, но Ollama не ответила');
  }
  if (currentMode() === 'local') return startLocal(opts);
  return startWsl(opts);
}

async function stop() {
  if (currentMode() === 'ollama') {
    await ollama.docker(eng(), 'stop');
    return { stopped: true, status: await status() };
  }
  if (currentMode() === 'local') return stopLocal();
  return stopWsl();
}

function stopOwnedGguf() {
  try { ggufChild?.kill(); } catch { /* The selected process may already have exited. */ }
}

module.exports = {
  status, start, stop, health, wslShell, wslProjectRoot,
  currentMode, setMode, startLocal, stopLocal, stopOwnedGguf, readState, writeState,
};

