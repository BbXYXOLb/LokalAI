'use strict';
// Тест жизненного цикла движка против mock-сервера (НЕ против реального!).
// Показывает, что start/stop/status работают и процесс действительно
// запускается/останавливается (pid alive -> dead).
// Запуск: node tests\lifecycle-mock.js
const path = require('path');
const engine = require('../core/engine');

function assert(cond, msg) {
  if (!cond) {
    console.error('FAIL:', msg);
    process.exit(1);
  }
  console.log('ok -', msg);
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return false; }
}

(async () => {
  const PORT = 9901;
  const MOCK = `node ${path.join(__dirname, '..', 'tools', 'mock-server.js')}`;
  engine.setMode('local');
  try {
    // 1) старт
    console.log('--- start mock ---');
    const r1 = await engine.startLocal({ command: MOCK, port: PORT, host: '127.0.0.1', force: true });
    assert(r1.started === true, 'start: запущен');
    assert(r1.status && r1.status.running === true, 'start: API отвечает');
    assert(r1.status && r1.status.modelLoaded === true, 'start: модель видна (mock)');
    assert(r1.status && r1.status.mode === 'local', 'start: mode=local');
    assert(r1.status && r1.status.port === PORT, 'start: смотрит нужный порт');
    assert(r1.status && pidAlive(r1.status.pid) === true, 'start: pid жив');

    // 2) статус
    const s = await engine.status();
    assert(s.running === true, 'status: running=true');
    assert(s.port === PORT, 'status: смотрит локальный порт');

    // 3) стоп
    console.log('--- stop mock ---');
    const r2 = await engine.stop();
    assert(r2.stopped === true, 'stop: остановлен');
    const s2 = await engine.status();
    assert(s2.running === false, 'stop: running=false');
    assert(pidAlive(s2.pid || -1) === false, 'stop: pid мертв');

    // 4) рестарт (команда/порт берутся из state — повторный startLocal без аргументов)
    console.log('--- start mock again ---');
    const r3 = await engine.start();
    assert(r3.started === true, 'restart: запущен повторно');
    const s3 = await engine.status();
    assert(s3.running === true, 'restart: API отвечает');
    assert(s3.port === PORT, 'restart: порт сохранён из state');
    assert(pidAlive(s3.pid) === true, 'restart: новый pid жив');

    // 5) финальная остановка
    const r4 = await engine.stop();
    assert(r4.stopped === true, 'final: остановлен');
    const s5 = await engine.status();
    assert(s5.running === false, 'final: running=false');
  } finally {
    engine.setMode('wsl'); // вернуть режим по умолчанию
  }

  // 6) реальный сервер (wsl) не должен пострадать
  const real = await engine.status();
  assert(real.mode === 'wsl' && real.port === 8003, 'real: режим wsl, порт 8003');
  assert(real.running === true, 'real: реальный сервер всё ещё работает');

  console.log('LIFECYCLE MOCK: PASS');
})().catch((e) => {
  console.error('ERROR:', e);
  process.exit(1);
});
