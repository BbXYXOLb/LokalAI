'use strict';
// Управление движком (llama-server или любой OpenAI-совместимый сервер).
// Два режима:
//   'wsl'    — реальный сервер в WSL2 через существующий скрипт (по умолчанию, продакшн).
//   'local'  — команда, запущенная напрямую из проекта (тесты/mock).
// Состояние локального режима: data/engine-state.json { mode, pid, host, port, log, startedAt }.
const { randomUUID } = require('node:crypto');
const { Socket } = require('node:net');
const profiles = require('./engine-profiles');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const engineHttp = require('./engine-http');
const ollama = require('./ollama');

const eng = engineHttp.current;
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
function currentMode() { if (eng().profile) return eng().profile.type; return ollama.enabled(eng()) ? 'ollama' : eng().localGguf ? 'local' : readState().mode || 'wsl'; }
function setMode(mode) {
  const st = readState();
  st.mode = mode;
  if (mode === 'wsl') { delete st.pid; delete st.host; delete st.port; delete st.log; delete st.command; }
  writeState(st);
  return st;
}
let ggufChild;
let nativeProfileId;
let dockerProfileId;
const selectedProfile = () => config.getConfig().engineProfiles?.active || null;
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return false; } }

// ---------- WSL ----------
let wslChild;
let leaseCheck;

function wslArgs(distro, command) { return ['-d', distro, '--', 'bash', '-lc', command]; }

function wslLog() { return path.join(root(), 'data', 'llama-server.log'); }

// Запустить команду в WSL-дистрибутиве, вернуть {ok, code, stdout, stderr}.
function wslShell(command, { timeoutMs = 120000, distro = eng().distro } = {}) {
  const args = wslArgs(distro, command);
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (obj) => {
      if (!settled) { settled = true; resolve(obj); }
    };
    let p;
    try {
      p = spawn('wsl', args, { shell: false, windowsHide: true });
    } catch (e) {
      return done({ ok: false, error: String(e) });
    }
    const timer = setTimeout(() => {
      try { p.kill(); } catch (e) { /* ignore */ }
      done({ ok: false, error: 'timeout', stdout, stderr });
    }, timeoutMs);
    p.stdout.setEncoding('utf8');
    p.stderr.setEncoding('utf8');
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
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

async function wslOwns(state, fresh = false) {
  if (!state.wslLease || !state.distro) return false;
  if (state.wslLease === wslChild?.token) return !wslChild.exited;
  if (!fresh && leaseCheck?.token === state.wslLease && Date.now() < leaseCheck.until) return leaseCheck.result;
  if (typeof state.pidFile !== 'string' || !state.pidFile.startsWith('/')) return null;
  const result = await wslShell(profiles.wslProbe(state.wslLease, state.pidFile), { timeoutMs: 3500, distro: state.distro });
  const owned = result.ok ? true : result.code === 3 ? false : null;
  leaseCheck = { token: state.wslLease, until: Date.now() + 5000, result: owned };
  return owned;
}

async function ownedWsl(state, distro) {
  return state.distro === distro && await wslOwns(state) === true;
}

function launchWsl(e, token, pidFile) {
  const args = e.profile ? profiles.wslLaunchArgs(e.profile, e, token, pidFile) :
    wslArgs(e.distro, profiles.wslLaunch(null, e, token, pidFile));
  const log = wslLog();
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const fd = fs.openSync(log, 'a');
  let child;
  try {
    fs.writeSync(fd, '\n[' + new Date().toISOString() + '] Запуск WSL ' + e.distro + '\n');
    if (e.profile) fs.writeSync(fd, 'Рабочая директория WSL: ' + (e.profile.cwd || '~') +
      '; исполняемый файл: ' + e.profile.executable + '; argv: ' + e.profile.args.length + '; env: ' + Object.keys(e.profile.env).join(', ') + '\n');
    child = spawn('wsl.exe', args, { windowsHide: true, stdio: ['ignore', fd, fd] });
  } finally { fs.closeSync(fd); }
  const attempt = { token, exited: false };
  wslChild = attempt;
  function finished(message) {
    if (attempt.exited) return;
    attempt.exited = true;
    attempt.message = message;
    try { fs.appendFileSync(log, '\n' + message + '\n'); } catch { /* The exit is still reported to the GUI. */ }
  }
  child.once('error', (error) => finished('Не удалось запустить wsl.exe: ' + (error.code || 'ошибка запуска')));
  child.once('close', (code, signal) => finished('Скрипт WSL завершился' + (signal ? ' (' + signal + ')' : ' с кодом ' + code)));
  child.unref();
  return attempt;
}

// ---------- API / статус ----------
function apiHostPort() {
  const e = eng();
  const st = readState();
  if (!e.profile && !e.localGguf && !ollama.enabled(e) && st.mode === 'local' && st.port) return { host: st.host || '127.0.0.1', port: st.port };
  return { host: e.host, port: e.port };
}
function apiEngine() { return { ...eng(), ...apiHostPort() }; }

async function readyHttp(e) {
  const r = await engineHttp.get(e, '/health', 4000);
  return r.status === 200 && r.data?.status === 'ok';
}

async function health() {
  const e = apiEngine();
  try {
    if (ollama.enabled(e)) { await ollama.tags(e); return true; }
    if (e.external) return !!(await engineHttp.get(e, '/v1/models', 6000)).data?.data?.length;
    return await readyHttp(e);
  } catch { return false; }
}

async function status({ retryAuth = false } = {}) {
  const e = apiEngine();
  const { host, port } = e;
  if (ollama.enabled(e)) {
    const models = await ollama.tags(e).catch(() => null);
    const model = models?.includes(e.modelId) ? e.modelId : null;
    if (models === null) dockerProfileId = null;
    return { running: models !== null, owned: !!ggufChild || !!dockerProfileId, runningProfileId: ggufChild ? nativeProfileId : dockerProfileId, modelLoaded: !!model, ok: !!model, model, models: models || [],
      ctx: e.contextSize || null, host, port, pid: null, mode: 'ollama' };
  }
  if (retryAuth) engineHttp.retry(e);
  let running = false;
  let auth;
  try {
    if (e.external) running = true;
    else {
      const health = await engineHttp.get(e, '/health', 4000);
      running = health.status === 200 && health.data?.status === 'ok' || health.status === 503;
      if (health.status === 503) {
        const mode = currentMode();
        const state = readState();
        const owned = Boolean(ggufChild || (mode === 'wsl' && await ownedWsl(state, e.distro)));
        return { running, loading: true, owned, runningProfileId: owned ? (ggufChild ? nativeProfileId : state.profileId) : null, modelLoaded: false, ok: false, host, port, mode };
      }
    }
  }
  catch (error) { if (error.code === engineHttp.code) auth = error; }
  let model = null;
  let ctx = null;
  let ok = running;
  let models = [];
  let available = false;
  if (running) {
    try {
      const r = await engineHttp.get(e, '/v1/models', 6000);
      available = r.status === 200 && Array.isArray(r.data?.data);
      models = available ? r.data.data.filter((model) => typeof model?.id === 'string') : [];
      const d = e.profile?.modelId ? models.find(({ id }) => id === e.profile.modelId) : models[0];
      if (d) {
        model = d.id || (r.data.models && r.data.models[0] && r.data.models[0].id) || null;
        ctx = d.meta && d.meta.n_ctx;
      } else {
        ok = false;
      }
    } catch (err) {
      if (err.code === engineHttp.code) auth = err;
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
  if (auth && !e.authError && !await portOpen(host, port)) {
    engineHttp.retry(e);
    auth = null;
    running = false;
  }
  const mode = currentMode();
  const owned = Boolean(ggufChild || (mode === 'wsl' && await ownedWsl(st, e.distro)));
  return { ...(auth ? { code: auth.code, error: auth.message } : {}),
    running: auth ? !e.authError : e.external ? available : running, modelLoaded: !!model, ok, model, ctx, host, port, pid,
    models: models.slice(0, 20).map(({ id }) => id.slice(0, 240)),
    modelMismatch: available && !model && !!e.profile?.modelId ? e.profile.modelId : null,
    runningProfileId: owned ? (ggufChild ? nativeProfileId : st.profileId) : null, owned, mode };
}

async function waitForReady(timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const s = await status();
    if (s.code || s.modelMismatch || (s.running && s.modelLoaded)) return s;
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
  if (cur.code) return { reused: true, status: cur };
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
      if (current.code) return { started: true, status: current };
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
function portOpen(host, port) {
  return new Promise((resolve) => {
    const socket = new Socket();
    const done = (open) => { socket.destroy(); resolve(open); };
    socket.setTimeout(800);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
    socket.connect(port, host);
  });
}

async function startWsl() {
  const e = eng();
  const cur = await status();
  if (cur.code || cur.modelLoaded) return { reused: true, status: cur };
  const timeout = (e.readyTimeoutSec || 300) * 1000;
  if (cur.loading) return { reused: true, status: await waitForReady(timeout) };
  if (cur.modelMismatch) return { reused: true, status: cur };
  if (await portOpen(e.host, e.port)) throw new Error('Порт занят. API llama-server на нём не подтвердил готовность.');
  const saved = readState();
  if (saved.wslLease) {
    const owned = await wslOwns(saved, true);
    if (owned === null) throw new Error('Не удалось проверить предыдущий запуск WSL. Откройте журнал движка.');
    if (owned) {
      if (saved.distro !== e.distro) throw new Error('В другом дистрибутиве WSL уже работает движок LokalAI.');
      return { reused: true, status: await waitForReady(timeout) };
    }
    writeState({ mode: 'wsl' });
  }
  const token = randomUUID();
  const pidFile = '/tmp/lokalai-engine-' + token + '/pid';
  const attempt = launchWsl(e, token, pidFile);
  writeState({ mode: 'wsl', wslLease: token, pidFile, distro: e.distro, profileId: selectedProfile(), startedAt: Date.now() });
  const deadline = Date.now() + timeout;
  do {
    const result = await status();
    if (result.modelLoaded || result.code || result.modelMismatch) return { started: !attempt.exited, reused: attempt.exited, status: result };
    if (attempt.exited && !result.loading) {
      if (readState().wslLease === token) writeState({ mode: 'wsl' });
      throw new Error(attempt.message + '. Проверьте журнал движка.');
    }
    await sleep(500);
  } while (Date.now() < deadline);
  throw new Error('WSL запущен, но API не подтвердил готовность модели за отведённое время. Проверьте журнал движка.');
}

async function stopWsl() {
  const state = readState();
  if (!state.wslLease || state.distro !== eng().distro) return { stopped: false, status: await status() };
  const killed = await wslShell(profiles.wslStop(state.wslLease, state.pidFile), { timeoutMs: 15000 });
  if (!killed.ok && await portOpen(eng().host, eng().port)) throw new Error('Владение процессом WSL не подтверждено');
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline && await portOpen(eng().host, eng().port)) await sleep(400);
  const stopped = !await portOpen(eng().host, eng().port);
  if (stopped) {
    engineHttp.retry(apiEngine());
    writeState({ mode: 'wsl' });
  }
  return { stopped, status: await status() };
}

async function startNative(profile) {
  const current = await status();
  if (current.code || current.modelLoaded || current.modelMismatch || (profile.type === 'native-ollama' && current.running)) return { reused: true, status: current };
  if (ggufChild || await portOpen(profile.host, profile.port)) throw new Error('Порт уже занят или движок запускается');
  const log = path.join(root(), 'data', 'local-server.log');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const fd = fs.openSync(log, 'a');
  let child;
  try {
    child = spawn(profile.executable, profile.args, { cwd: profile.cwd || path.dirname(profile.executable),
      env: { ...process.env, ...(profile.type === 'native-ollama' ? { OLLAMA_HOST: profile.host + ':' + profile.port } : {}), ...profile.env },
      stdio: ['ignore', fd, fd], windowsHide: true });
  } finally { fs.closeSync(fd); }
  ggufChild = child;
  nativeProfileId = selectedProfile();
  const clear = () => { if (ggufChild === child) { ggufChild = null; nativeProfileId = null; } };
  child.once('exit', clear);
  child.once('error', clear);
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  const deadline = Date.now() + profile.readyTimeoutSec * 1000;
  while (ggufChild === child && Date.now() < deadline) {
    const result = await status();
    if (result.code || result.modelLoaded || result.modelMismatch || (profile.type === 'native-ollama' && result.running)) return { started: true, status: result };
    await sleep(500);
  }
  stopOwnedGguf();
  throw new Error('Нативный движок завершился или не ответил вовремя. Проверьте журнал.');
}

// ---------- единый интерфейс ----------
async function start(opts = {}) {
  const e = eng();
  if (e.external) return { reused: true, status: await status() };
  if (e.profile?.type.startsWith('native-')) return startNative(e.profile);
  if (ollama.enabled(e)) {
    const existing = await status();
    if (existing.running) return { reused: true, status: existing };
    if (await portOpen(e.host, e.port)) throw new Error('Порт Ollama занят другим процессом');
    await ollama.docker(eng(), 'start');
    const deadline = Date.now() + 45000;
    do {
      const result = await status();
      if (result.running) {
        dockerProfileId = selectedProfile();
        return { started: true, status: { ...result, owned: !!dockerProfileId, runningProfileId: dockerProfileId } };
      }
      await sleep(1000);
    } while (Date.now() < deadline);
    throw new Error('Контейнер запущен, но Ollama не ответила');
  }
  if (currentMode() === 'local') return startLocal(opts);
  return startWsl(opts);
}

async function stop() {
  if (eng().external) return { stopped: false };
  if (eng().profile?.type.startsWith('native-')) {
    if (!ggufChild) return { stopped: false };
    const child = ggufChild;
    const exited = new Promise((resolve) => child.once('exit', () => resolve(true)));
    child.kill();
    return { stopped: await Promise.race([exited, sleep(5000).then(() => false)]) };
  }
  if (ollama.enabled(eng())) {
    if (!eng().container && !eng().dockerContext) return { stopped: false };
    await ollama.docker(eng(), 'stop');
    dockerProfileId = null;
    return { stopped: true, status: await status() };
  }
  if (currentMode() === 'local') return stopLocal();
  return stopWsl();
}

function stopOwnedGguf() {
  try { ggufChild?.kill(); } catch { /* The selected process may already have exited. */ }
}

module.exports = {
  status, start, stop, health, apiEngine, wslShell,
  portOpen, currentMode, setMode, startLocal, stopLocal, stopOwnedGguf, readState, writeState,
};

