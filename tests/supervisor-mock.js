'use strict';
// Тест supervisor против mock-сервера:
// 1) старт mock, 2) desired-on (supervisor фиксирует работающий движок),
// 3) kill mock (имитация краха), 4) tick -> supervisor сам перезапускает движок,
// 5) desired-off -> supervisor останавливает движок.
// Реальный сервер (wsl, 8003) не затрагивается.
const path = require('path');
const engine = require('../core/engine');
const sup = require('../core/supervisor');
const { gate } = require('../telegram/gate');

function assert(cond, msg) {
  if (!cond) {
    console.error('FAIL:', msg);
    process.exit(1);
  }
  console.log('ok -', msg);
}

(async () => {
  const PORT = 9901;
  const MOCK = `node ${path.join(__dirname, '..', 'tools', 'mock-server.js')}`;
  engine.setMode('wsl');
  const realBefore = await engine.status();
  engine.setMode('local');
  try {
    // Чистое состояние: тест не зависит от накопленного счёта перезапусков
    // и от «зависшего» starting-флага предыдущих запусков.
    const stInit = sup.readState();
    stInit.restarts = 0;
    stInit.starting = false;
    sup.writeState(stInit);

    // 1) старт mock
    const r1 = await engine.startLocal({ command: MOCK, port: PORT, host: '127.0.0.1', force: true });
    assert(r1.status.running === true, 'mock запущен');

    // 2) supervisor: desired on
    const st0 = await sup.status();
    assert(st0.engine.running === true, 'supervisor видит работающий движок');
    await sup.desiredOn();
    const st1 = await sup.status();
    assert(st1.desired === 'on', 'desired=on');
    assert(st1.lastReady !== null, 'lastReady установлен');

    // 3) имитация краха: убить mock
    const st2 = await engine.status();
    const deadPid = st2.pid;
    process.kill(deadPid, 'SIGTERM');
    await new Promise((r) => setTimeout(r, 2000));
    const st3 = await engine.status();
    assert(st3.running === false, 'mock упал (имитация)');

    await gate(async () => {
      await sup.tick();
      assert((await engine.status()).running === false, 'supervisor: активная задача откладывает перезапуск');
      assert(sup.readState().restarts === 0, 'supervisor: отложенный перезапуск не расходует лимит');
    });

    // 4) tick -> supervisor перезапускает
    await sup.tick();
    const st4 = await engine.status();
    assert(st4.running === true, 'supervisor перезапустил движок');
    assert(st4.pid && st4.pid !== deadPid, 'новый pid отличается от упавшего');
    const supst = await sup.status();
    assert(supst.restarts >= 1, 'счётчик перезапусков увеличен');

    // 5) desired off -> supervisor останавливает
    await sup.desiredOff();
    const st5 = await engine.status();
    assert(st5.running === false, 'supervisor остановил движок');
  } finally {
    const supst = sup.readState();
    supst.managed = false;
    supst.restarts = 0;
    supst.starting = false;
    sup.writeState(supst);
    engine.setMode('wsl');
  }

  // реальный сервер не должен пострадать
  const real = await engine.status();
  assert(real.mode === 'wsl' && real.port === realBefore.port && real.running === realBefore.running, 'реальный сервер не пострадал');

  console.log('SUPERVISOR MOCK: PASS');
})().catch((e) => {
  console.error('ERROR:', e);
  process.exit(1);
});
