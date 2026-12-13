'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');

function createProcessJobs(root) {
  const active = new Map();
  const locks = new Set();
  const paths = (id) => path.join(root, id);
  const describe = (id) => {
    if (!/^[\da-f-]{36}$/.test(id)) return null;
    const job = active.get(id);
    if (job) return { ...job.state, ms: Date.now() - job.state.startedAt };
    try {
      const state = JSON.parse(fs.readFileSync(paths(id) + '.json', 'utf8'));
      return state.finishedAt ? state : { ...state, status: 'interrupted', reason: 'application-interrupted' };
    } catch { return null; }
  };

  function output(id, stream, offset = 0, pageSize = 32768) {
    if (!describe(id) || !['stdout', 'stderr'].includes(stream) || !Number.isSafeInteger(offset) || offset < 0) return null;
    const fd = fs.openSync(paths(id) + '.' + stream, 'r');
    try {
      const chunk = Buffer.alloc(pageSize);
      const bytes = fs.readSync(fd, chunk, 0, chunk.length, offset);
      return { data: chunk.subarray(0, bytes).toString('base64'), next: offset + bytes };
    } finally { fs.closeSync(fd); }
  }

  async function run(binary, argv, options = {}) {
    const { signal, onProgress, onOutput, key, cwd, env, shell, windowsVerbatimArguments, convId, workspaceId, input, preview = 8000, startTimeout = 15000, timeout = 3600000 } = options;
    signal?.throwIfAborted();
    if (key && locks.has(key)) return { exit: null, reason: 'process-already-running', stdout: '', stderr: '' };
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const id = randomUUID();
    const prefix = paths(id);
    const state = { id, status: 'starting', startedAt: Date.now(), exit: null, convId, workspaceId };
    const persist = () => {
      fs.writeFileSync(prefix + '.tmp', JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(prefix + '.tmp', prefix + '.json');
    };
    fs.closeSync(fs.openSync(prefix + '.stdout', 'wx', 0o600));
    fs.closeSync(fs.openSync(prefix + '.stderr', 'wx', 0o600));
    persist();
    if (key) locks.add(key);
    const win = process.platform === 'win32';
    const logs = {};
    let notifyAt = 0;
    function notify(force) {
      if (!force && Date.now() - notifyAt < 500) return;
      notifyAt = Date.now();
      try { onProgress?.({ ...state, ms: notifyAt - state.startedAt,
        stdout: logs.stdout?.tail || '', stderr: logs.stderr?.tail || '' }); } catch { /* telemetry is optional */ }
    }
    try {
      return await new Promise((resolve) => {
        let startTimer, runTimer, heartbeat, reason;
        const child = spawn(binary, argv, { cwd, env, shell, windowsVerbatimArguments, detached: !win, windowsHide: true,
          stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
        const stop = (why) => {
          if (reason) return;
          reason = why;
          state.status = 'stopping';
          notify(true);
          if (!child.pid) return;
          if (win) {
            const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
            spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
              .once('error', () => child.kill())
              .once('exit', (code) => { if (code !== 0 && child.exitCode === null) child.kill(); });
          } else {
            try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill(); }
          }
        };
        const abort = () => stop('cancelled');
        active.set(id, { state, stop });
        signal?.addEventListener('abort', abort, { once: true });
        notify(true);
        startTimer = setTimeout(() => stop('start-timeout'), startTimeout);
        for (const stream of ['stdout', 'stderr']) {
          const log = logs[stream] = { head: '', tail: '', chars: 0 };
          child[stream].setEncoding('utf8');
          child[stream].on('data', (text) => {
            try { fs.appendFileSync(prefix + '.' + stream, text); }
            catch { stop('log-write-failed'); }
            try { onOutput?.(stream, text); } catch { /* diagnostic observer */ }
            log.chars += text.length;
            log.head = (log.head + text).slice(0, Math.floor(preview / 2));
            log.tail = (log.tail + text).slice(-Math.floor(preview / 2));
            notify(false);
          });
        }
        child.once('spawn', () => {
          clearTimeout(startTimer);
          if (signal?.aborted) abort();
          if (!reason) state.status = 'running';
          runTimer = setTimeout(() => stop('execution-timeout'), timeout);
          heartbeat = setInterval(() => notify(false), 1000);
          notify(true);
        });
        child.once('error', (error) => { reason ||= error.code || 'process-start-failed'; });
        if (input) {
          child.stdin.on('error', () => {});
          child.stdin.end(input);
        }
        child.once('close', (exit, processSignal) => {
          clearTimeout(startTimer);
          clearTimeout(runTimer);
          clearInterval(heartbeat);
          signal?.removeEventListener('abort', abort);
          const format = ({ head, tail, chars }) => chars > preview ? head + '\n…\n' + tail : head + tail.slice(Math.max(0, head.length + tail.length - chars));
          Object.assign(state, { exit, finishedAt: Date.now(), status: exit === 0 && !reason ? 'done' : 'failed',
            reason: reason || (processSignal ? 'process-signal' : exit === 0 ? null : 'nonzero-exit') });
          let logSaved = true;
          try { persist(); } catch { logSaved = false; }
          notify(true);
          resolve({ ...state, jobId: id, ms: state.finishedAt - state.startedAt, logSaved,
            timeout: reason === 'execution-timeout' || reason === 'start-timeout',
            stdout: format(logs.stdout), stderr: format(logs.stderr), outputTruncated: Object.values(logs).some(({ chars }) => chars > preview) });
        });
      });
    } finally {
      active.delete(id);
      locks.delete(key);
    }
  }

  // Docker owns the child process. Mirror its streams into the same scoped
  // journal as host jobs without launching another process.
  async function capture({ convId, workspaceId, onProcess, signal }, invoke) {
    const id = randomUUID();
    const state = { id, convId, workspaceId, startedAt: Date.now(), status: 'starting' };
    const prefix = paths(id);
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    for (const stream of ['stdout', 'stderr']) fs.writeFileSync(prefix + '.' + stream, '', { flag: 'wx', mode: 0o600 });
    const publish = () => {
      fs.writeFileSync(prefix + '.json', JSON.stringify(state), { mode: 0o600 });
      // Capture stores output separately. A telemetry fault must never prevent
      // launch or replace the original exception in finally.
      try { onProcess?.({ ...state, stdout: '', stderr: '' }); } catch { /* optional telemetry */ }
    };
    const controller = new AbortController();
    const execution = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    active.set(id, { state, stop(reason) { state.reason = reason; controller.abort(); } });
    let remaining = 8 * 1024 ** 2;
    try {
      publish();
      const result = await invoke((stream, bytes) => {
        if (remaining) fs.appendFileSync(prefix + '.' + stream, bytes.subarray(0, remaining));
        if (bytes.length > remaining) state.logTruncated = true;
        remaining = Math.max(0, remaining - bytes.length);
      }, execution);
      state.exit = result.exit;
      state.reason = result.reason;
      return { ...result, jobId: id, logTruncated: !!state.logTruncated };
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      return { jobId: id, exit: null, reason: state.reason, stdout: '', stderr: 'Команда остановлена' };
    } finally {
      active.delete(id);
      state.status = state.exit === 0 ? 'done' : 'failed';
      state.finishedAt = Date.now();
      publish();
    }
  }

  return { run, capture, describe, output, stop(id) {
    const job = active.get(id);
    job?.stop('cancelled');
    return !!job;
  }, stopAll() { for (const job of active.values()) job.stop('application-exit'); } };
}

let shared;
function processJobs() {
  return shared ||= createProcessJobs(require('./config').resolvePath('data/process-jobs'));
}

module.exports = { createProcessJobs, processJobs };
