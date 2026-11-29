'use strict';
// Управление WSL2 + llama-server: start / stop / status.
// Аргументы берём из config.json (engine.*). Запуск — через существующий скрипт.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const net = require('./net');

function eng() {
  return config.getConfig().engine;
}
function root() {
  return config.ROOT;
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// D:\LokalAI -> /mnt/d/LokalAI
function wslProjectRoot() {
  const winRoot = root();
  const m = winRoot.match(/^([A-Za-z]):[\\\/]?(.*)$/);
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
      if (!settled) {
        settled = true;
        resolve(obj);
      }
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

function apiBase() {
  const e = eng();
  return `http://${e.host}:${e.port}`;
}

async function health() {
  try {
    const r = await net.httpJson('GET', `${apiBase()}/health`, { timeoutMs: 4000 });
    return !!(r.data && r.data.status === 'ok');
  } catch (e) {
    return false;
  }
}

async function status() {
  const e = eng();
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
  try {
    const pidFile = path.join(root(), e.pidFile || 'data/llama-server.pid');
    pid = fs.readFileSync(pidFile, 'utf8').trim() || null;
  } catch (err) {
    /* нет pidfile */
  }
  return { running, modelLoaded: !!model, ok, model, ctx, host: e.host, port: e.port, pid };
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

async function start({ force = false } = {}) {
  const e = eng();
  const cur = await status();
  if (cur.running && cur.modelLoaded && !force) return { started: false, reused: true, status: cur };

  const wslRoot = wslProjectRoot();
  const log = `${wslRoot}/${(e.logPath || 'data/llama-server.log').replace(/[\\/]/g, '/')}`;
  const pid = `${wslRoot}/${(e.pidFile || 'data/llama-server.pid').replace(/[\\/]/g, '/')}`;
  const ctxExport = e.forceContext ? `export PI2_CTX="${e.contextSize}";` : '';
  const cmd = [
    `export PI2_LLAMA_SERVER_BIN="${e.serverBin}"`,
    `export PI2_LLAMA_MODEL="${e.model}"`,
    `export PI2_DRAFT_VOCAB="${e.draftVocab}"`,
    ctxExport,
    `rm -f "${pid}"`,
    `nohup "${e.launchScript}" > "${log}" 2>&1 &`,
    `echo $! > "${pid}"`,
    `echo LAUNCHED_PID=$(cat "${pid}")`,
  ].join(' ; ');

  const launched = await wslShell(cmd, { timeoutMs: 60000 });
  const st = await waitForReady((e.readyTimeoutSec || 300) * 1000);
  return { started: true, reused: false, launched, status: st };
}

async function stop() {
  const e = eng();
  const wslRoot = wslProjectRoot();
  const pid = `${wslRoot}/${(e.pidFile || 'data/llama-server.pid').replace(/[\\/]/g, '/')}`;
  const modelArg = e.model;
  const cmd = [
    `PID=$(cat "${pid}" 2>/dev/null || true)`,
    `if [ -n "$PID" ]; then kill -TERM "$PID" 2>/dev/null || true; fi`,
    `pkill -f "[l]lama-server --model ${modelArg}" 2>/dev/null || true`,
    `sleep 2`,
    `if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then kill -KILL "$PID" 2>/dev/null || true; fi`,
    `rm -f "${pid}"`,
  ].join(' ; ');

  const killed = await wslShell(cmd, { timeoutMs: 60000 });
  const startWait = Date.now();
  while (Date.now() - startWait < 30000) {
    const s = await status();
    if (!s.running) return { stopped: true, killed, status: s };
    await sleep(1500);
  }
  return { stopped: false, killed, status: await status() };
}

module.exports = { status, start, stop, health, wslShell, wslProjectRoot };
