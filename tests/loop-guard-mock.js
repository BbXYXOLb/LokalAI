'use strict';
// Тесты защиты от зацикливания (core/loop-guard.js).
const guard = require('../core/loop-guard');

let pass = 0;
function ok(cond, msg) {
  if (!cond) {
    console.error('FAIL:', msg);
    process.exit(1);
  }
  pass++;
  console.log('ok -', msg);
}

// 1) хэши: порядок ключей аргументов не важен
const h1 = guard.actionHash('run', { a: 1, b: 2 });
const h2 = guard.actionHash('run', { b: 2, a: 1 });
const h3 = guard.actionHash('run', { a: 1, b: 3 });
ok(h1 === h2, 'нормализация аргументов: порядок ключей игнорируется');
ok(h1 !== h3, 'разные аргументы -> разные хэши');
ok(guard.normalizeArgs({ x: [1, { z: 1, y: 2 }] }) === '{"x":[1,{"y":2,"z":1}]}', 'вложенная нормализация');

// 2) разные действия подряд — ок
let g = guard.createLoopGuard({ maxSameActionRepeats: 3, maxLoops: 10 });
for (let i = 1; i <= 5; i++) {
  const v = g.check({ tool: 'tool' + i, args: { n: i } });
  ok(v.ok, 'разные действия не блокируются (i=' + i + ')');
}

// 3) одно действие подряд > maxSameActionRepeats → стоп
g = guard.createLoopGuard({ maxSameActionRepeats: 2, maxLoops: 100 });
const a1 = g.check({ tool: 'fs.read', args: { path: '/a' } });
const a2 = g.check({ tool: 'fs.read', args: { path: '/a' } });
const a3 = g.check({ tool: 'fs.read', args: { path: '/a' } });
ok(a1.ok && a2.ok && !a3.ok, '3-й повторный вызов остановлен (лимит 2)');
ok(a3.reason === 'same-action-repeated', 'причина: same-action-repeated');

// 4) смена действия сбрасывает счётчик «подряд»
const b1 = g.check({ tool: 'fs.read', args: { path: '/b' } });
const b2 = g.check({ tool: 'fs.read', args: { path: '/b' } });
ok(b1.ok && b2.ok, 'другое действие снова разрешено');

// 5) общее число шагов → max-loops
g = guard.createLoopGuard({ maxSameActionRepeats: 10, maxLoops: 3 });
g.check({ tool: 't1', args: {} });
g.check({ tool: 't2', args: {} });
const m1 = g.check({ tool: 't3', args: {} });
const m2 = g.check({ tool: 't4', args: {} });
ok(m1.ok && !m2.ok && m2.reason === 'max-loops', 'превышение max-loops');

// 6) повторяющийся результат (состояние не меняется)
g = guard.createLoopGuard({ maxSameActionRepeats: 5, maxLoops: 100, maxSameResultRepeats: 2 });
g.check({ tool: 'terminal.run', args: { cmd: 'ls' } }, 'total 0');
const r1 = g.check({ tool: 'terminal.run', args: { cmd: 'ls' } }, 'total 0');
const r2 = g.check({ tool: 'terminal.run', args: { cmd: 'ls' } }, 'total 0');
ok(r1.reason === 'repeated-result' || r2.reason === 'repeated-result', 'повторный результат обнаружен');
ok(r2.ok === true, 'repeated-result — мягкий сигнал (цикл может продолжить)');

// 7) action-cycle: чередование A-B-A-B с неизменным результатом → жёсткий стоп
g = guard.createLoopGuard({ maxSameActionRepeats: 10, maxLoops: 100 });
g.check({ tool: 'a', args: {} }, 'R');
g.check({ tool: 'b', args: {} }, 'R');
g.check({ tool: 'a', args: {} }, 'R');
const cyc2 = g.check({ tool: 'b', args: {} }, 'R');
ok(cyc2.ok === false && cyc2.reason === 'action-cycle', 'A-B-A-B (результат неизмен) -> action-cycle');
ok(cyc2.period === 2, 'action-cycle: период 2');

// 8) постоянная серия — не цикл (повтором управляет noProgress)
g = guard.createLoopGuard({ maxSameActionRepeats: 10, maxLoops: 100 });
let constIsCycle = false;
for (let i = 0; i < 6; i++) {
  const v = g.check({ tool: 'a', args: {} }, 'R');
  if (v.reason === 'action-cycle') constIsCycle = true;
}
ok(!constIsCycle, 'постоянная серия не считается циклом');

// 9) период 3: A-B-C-A-B-C
g = guard.createLoopGuard({ maxSameActionRepeats: 10, maxLoops: 100 });
let cyc3 = null;
for (let i = 0; i < 6; i++) {
  cyc3 = g.check({ tool: 'abc' + (i % 3), args: {} }, 'R');
}
ok(cyc3.ok === false && cyc3.reason === 'action-cycle' && cyc3.period === 3, 'A-B-C-A-B-C -> action-cycle, период 3');

// 10) чередование, но результат каждый раз меняется — прогресс, не цикл
g = guard.createLoopGuard({ maxSameActionRepeats: 10, maxLoops: 100 });
let progIsCycle = false;
for (let i = 0; i < 6; i++) {
  const v = g.check({ tool: i % 2 ? 'a' : 'b', args: {} }, 'R' + i);
  if (v.reason === 'action-cycle') progIsCycle = true;
}
ok(!progIsCycle, 'чередование с меняющимся результатом не считается циклом');

// 11) reset
g.reset();
const z = g.check({ tool: 't', args: {} });
ok(z.ok && z.step === 1, 'reset обнуляет счётчики');

// 8) verdicts/stats
ok(g.verdicts().length === 1, 'вердикты фиксируются');
ok(g.stats().total === 1, 'stats.total');

console.log(`loop-guard-mock: PASS (${pass} проверок)`);
process.exit(0);