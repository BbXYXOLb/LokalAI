'use strict';
// Мониторинг GPU (nvidia-smi) + статус движка. Токен-скорость — по стриму в llm.js.
const { spawn, spawnSync } = require('child_process');
const config = require('./config');

const GPU_FIELDS = 'memory.used,memory.total,temperature.gpu,utilization.gpu,power.draw';

function parseGpuLine(line) {
  const p = line.split(',').map((s) => s.trim());
  return {
    ok: true,
    memoryUsedMiB: parseInt(p[0], 10),
    memoryTotalMiB: parseInt(p[1], 10),
    tempC: parseInt(p[2], 10),
    utilPct: parseInt(p[3], 10),
    powerW: p[4] === '' ? null : parseFloat(p[4]),
  };
}

function gpu() {
  try {
    const r = spawnSync('nvidia-smi', ['--query-gpu=' + GPU_FIELDS, '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 8000 });
    if (r.status !== 0) {
      return { ok: false, error: r.error?.message || (r.stderr || '').trim() || 'nvidia-smi завершился без результата' };
    }
    const line = (r.stdout || '').trim().split('\n')[0];
    if (!line) return { ok: false, error: 'пустой вывод' };
    return parseGpuLine(line);
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
}

// Асинхронный вариант — для Electron main process (не блокирует event loop).
function gpuAsync() {
  return new Promise((resolve) => {
    let p;
    try {
      p = spawn('nvidia-smi', ['--query-gpu=' + GPU_FIELDS, '--format=csv,noheader,nounits']);
    } catch (e) {
      resolve({ ok: false, error: String(e && e.message ? e.message : e) });
      return;
    }
    let out = '';
    let err = '';
    const timer = setTimeout(() => { try { p.kill(); } catch (e) { /* ignore */ } }, 8000);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: String(e && e.message ? e.message : e) }); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) { resolve({ ok: false, error: err.trim() || 'nvidia-smi завершился без результата' }); return; }
      const line = (out || '').trim().split('\n')[0];
      if (!line) { resolve({ ok: false, error: 'пустой вывод' }); return; }
      resolve(parseGpuLine(line));
    });
  });
}

let lastSnap = null;
let lastSnapAt = 0;

// minIntervalMs: если последний снапшот моложе порога, вернуть кэшированную
// копию (loop в main.js во время активных модельных ходов; force — без кэша).
async function snapshot({ minIntervalMs = 0, force = false } = {}) {
  const now = Date.now();
  if (!force && minIntervalMs > 0 && lastSnap && now - lastSnapAt < minIntervalMs) {
    return { ...lastSnap, cached: true };
  }
  const [gpuInfo, engineStatus] = await Promise.all([
    gpuAsync(),
    (async () => {
      try {
        const engine = require('./engine');
        return await engine.status();
      } catch (e) {
        return { error: String(e && e.message ? e.message : e) };
      }
    })(),
  ]);
  const snap = { ts: Date.now(), gpu: gpuInfo, engine: engineStatus };
  lastSnap = snap;
  lastSnapAt = Date.now();
  return snap;
}

module.exports = { gpu, gpuAsync, snapshot };

