'use strict';
// Мониторинг GPU (nvidia-smi) + статус движка. Токен-скорость — по стриму в llm.js.
const { spawnSync } = require('child_process');
const config = require('./config');

function gpu() {
  const fields = 'memory.used,memory.total,temperature.gpu,utilization.gpu,power.draw';
  try {
    const r = spawnSync(
      'nvidia-smi',
      ['--query-gpu=' + fields, '--format=csv,noheader,nounits'],
      { encoding: 'utf8', timeout: 8000 }
    );
    if (r.status !== 0) return { ok: false, error: (r.stderr || '').trim() };
    const line = (r.stdout || '').trim().split('\n')[0];
    const p = line.split(',').map((s) => s.trim());
    return {
      ok: true,
      memoryUsedMiB: parseInt(p[0], 10),
      memoryTotalMiB: parseInt(p[1], 10),
      tempC: parseInt(p[2], 10),
      utilPct: parseInt(p[3], 10),
      powerW: p[4] === '' ? null : parseFloat(p[4]),
    };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
}

async function snapshot() {
  const gpuInfo = gpu();
  let engineStatus = null;
  try {
    const engine = require('./engine');
    engineStatus = await engine.status();
  } catch (e) {
    engineStatus = { error: String(e && e.message ? e.message : e) };
  }
  return { ts: Date.now(), gpu: gpuInfo, engine: engineStatus };
}

module.exports = { gpu, snapshot };
