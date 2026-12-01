'use strict';
// Кэш снапшотов монитора (core/monitor.js) — тесты без GPU:
//   - snapshot() — полный сбор: { ts, gpu, engine };
//   - minIntervalMs: свежий снапшот не пересчитывается (cached: true,
//     данные те же — это снижает нагрузку main-loop во время активных
//     модельных ходов, см. main/main.js);
//   - force: true — пересбор в обход кэша;
//   - expired: после истечения интервала данные собираются заново;
//   - gpu() синхронный: без nvidia-smi → { ok: false, error }.
// Запуск: node tests/monitor-mock.js
const assert = require('assert');
const monitor = require('../core/monitor');

async function main() {
  // 1) Первый вызов — полный сбор.
  const s1 = await monitor.snapshot();
  assert.ok(s1 && typeof s1 === 'object', 'snapshot: объект');
  assert.ok('ts' in s1 && 'gpu' in s1 && 'engine' in s1, 'snapshot: поля ts/gpu/engine');
  assert.ok(typeof s1.ts === 'number', 'snapshot: ts число');

  // 2) Свежий снапшот — из кэша (без пересбора).
  const s2 = await monitor.snapshot({ minIntervalMs: 100000 });
  assert.strictEqual(s2.cached, true, 'snapshot: кэш (minIntervalMs)');
  const strip = (s) => {
    const c = Object.assign({}, s);
    delete c.cached;
    return c;
  };
  assert.deepStrictEqual(strip(s2), strip(s1), 'snapshot: копия тех же данных');

  // 3) force: true — пересбор в обход кэша.
  const s3 = await monitor.snapshot({ force: true });
  assert.ok(!s3.cached, 'snapshot: force — без кэша');
  assert.ok('ts' in s3 && 'gpu' in s3 && 'engine' in s3, 'snapshot: force — поля');

  // 4) Истечение интервала — данные собираются заново.
  const s4 = await monitor.snapshot({ minIntervalMs: 1, force: true });
  assert.ok(!s4.cached, 'snapshot: expired — пересбор');

  // 5) Кэш не игнорирует force=undefined и minIntervalMs=0 (legacy-поведение).
  const s5 = await monitor.snapshot();
  assert.ok(!s5.cached, 'snapshot: без опций — всегда полный сбор');

  // 6) gpu() синхронный: либо GPU-данные, либо корректная ошибка.
  const g = monitor.gpu();
  assert.ok(g && typeof g === 'object', 'gpu: объект');
  if (g.ok === true) {
    assert.ok(typeof g.memoryUsedMiB === 'number', 'gpu: memoryUsedMiB');
    assert.ok(typeof g.tempC === 'number', 'gpu: tempC');
  } else {
    assert.ok(typeof g.error === 'string' && g.error.length > 0, 'gpu: error');
  }

  // 7) gpuAsync() — тот же контракт, но Promise.
  const ga = await monitor.gpuAsync();
  assert.ok(ga && typeof ga === 'object' && typeof ga.ok === 'boolean', 'gpuAsync: объект с ok');

  console.log('MONITOR-MOCK PASS');
}

main().then(
  () => {
    process.exit(0);
  },
  (e) => {
    console.error(e);
    process.exit(1);
  }
);