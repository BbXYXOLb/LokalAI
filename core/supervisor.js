'use strict';
// Supervisor: независимый от LLM управляющий процесс для движка.
// Держит «желаемое состояние» (on/off) и через watchdog сам запускает/останавливает
// движок, в т.ч. при падении процесса. Может работать отдельно от UI (например,
// запущенный через планировщик задач).
//
// Состояние: data/supervisor-state.json
//   { desired: 'on'|'off', managed: bool, restarts, lastError, lastReady, since, pid }
// managed=false (стартовое) — supervisor не трогает уже работающий сервер,
// пока через него не был нажат «включить».
const fs = require('fs');
const path = require('path');
const config = require('./config');
const engine = require('./engine');
const { gate } = require('../telegram/gate');

const ROOT = config.ROOT;
const MAX_BACKOFF_RESTARTS = 10;

function stateFile() { return path.join(ROOT, 'data', 'supervisor-state.json'); }
function readState() {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    if (!s.desired) s.desired = 'off';
    return s;
  } catch (e) {
    return { desired: 'off', restarts: 0 };
  }
}
function writeState(st) {
  try {
    fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify(st, null, 2));
  } catch (e) {
    console.error('supervisor: writeState:', e);
  }
}
function logEvent(type, extra) {
  const obj = { ts: new Date().toISOString(), type };
  if (extra) Object.assign(obj, extra);
  try { fs.appendFileSync(path.join(ROOT, 'data', 'supervisor.log'), JSON.stringify(obj) + '\n'); } catch (e) { /* ignore */ }
  console.log('[supervisor]', type, JSON.stringify(extra || {}));
}

async function status() {
  const st = readState();
  let es = null;
  try { es = await engine.status(); } catch (e) { es = { error: String(e) }; }
  return {
    desired: st.desired || 'off',
    managed: !!st.managed,
    restarts: st.restarts || 0,
    lastError: st.lastError || null,
    lastReady: st.lastReady || null,
    since: st.since || null,
    supervisorPid: st.pid || null,
    engine: es,
  };
}

async function desiredOn() {
  const st = readState();
  st.desired = 'on';
  st.managed = true;
  if (!st.since) st.since = Date.now();
  writeState(st);
  logEvent('desired-on');
  await tick();
}

async function desiredOff() {
  const st = readState();
  st.desired = 'off';
  writeState(st);
  logEvent('desired-off');
  await tick();
}

// Один цикл проверки: привести реальное состояние к желаемому.
async function tick() {
  // Desktop jobs, LAN and Telegram use this same cross-process lock.
  if (readState().desired !== 'on') return reconcileEngine();
  try {
    return await gate(reconcileEngine, { wait: 0 });
  } catch (error) {
    if (!/database (?:is )?(?:locked|busy)/i.test(error.message)) throw error;
  }
}

async function reconcileEngine() {
  const st = readState();
  if (st.starting) return; // предыдущий цикл ещё запускает/останавливает
  let es;
  try {
    es = await engine.status();
  } catch (e) {
    logEvent('engine-status-error', { error: String(e) });
    return;
  }
  const desired = st.desired || 'off';

  if (desired === 'on') {
    if (es.code === require('./engine-http').code) {
      if (st.lastError !== es.error) writeState({ ...st, lastError: es.error });
      return;
    }
    if (es.running && (es.modelLoaded || es.mode === 'ollama')) {
      if (!st.lastReady || st.lastError) {
        st.lastError = null;
        st.lastReady = Date.now();
        writeState(st);
      }
      return;
    }
    if ((st.restarts || 0) >= MAX_BACKOFF_RESTARTS) {
      logEvent('backoff', { restarts: st.restarts, note: 'лимит перезапусков, ждём ручного вмешательства' });
      return;
    }
    st.restarts = (st.restarts || 0) + 1;
    st.starting = true;
    st.lastError = `движок не готов: running=${es.running} model=${es.model || ''}`;
    writeState(st);
    logEvent('restart', { n: st.restarts });
    try {
      const r = await engine.start({ force: true });
      const s = r && r.status;
      const ready = !!(s && s.running && (s.modelLoaded || s.mode === 'ollama'));
      st.lastReady = ready ? Date.now() : null;
      st.lastError = ready ? null : s?.error || (s ? 'статус после start: ' + JSON.stringify(s) : 'нет статуса');
    } catch (e) {
      st.lastError = String(e);
    }
    st.starting = false;
    writeState(st);
    logEvent(st.lastError ? 'start-failed' : 'started', st.lastError ? { error: st.lastError } : {});
  } else if (desired === 'off' && st.managed && es.running && (es.modelLoaded || es.mode === 'ollama')) {
    st.starting = true;
    writeState(st);
    logEvent('stop');
    try {
      await engine.stop();
    } catch (e) {
      logEvent('stop-error', { error: String(e) });
    }
    st.starting = false;
    writeState(st);
  }
}

async function run() {
  const tickMs = parseInt(process.env.SUP_TICK_MS || '15000', 10);
  const st = readState();
  st.pid = process.pid;
  st.since = Date.now();
  writeState(st);
  logEvent('supervisor-start', { tickMs });
  let stopping = false;
  const stopHandler = () => { stopping = true; };
  process.on('SIGINT', stopHandler);
  process.on('SIGTERM', stopHandler);
  while (!stopping) {
    config.resetConfig();
    try { await tick(); } catch (e) { logEvent('tick-error', { error: String(e) }); }
    await new Promise((r) => setTimeout(r, tickMs));
  }
  logEvent('supervisor-stop');
  const s2 = readState();
  delete s2.pid;
  writeState(s2);
  process.exit(0);
}

module.exports = { status, desiredOn, desiredOff, tick, run, readState, writeState, MAX_BACKOFF_RESTARTS };
