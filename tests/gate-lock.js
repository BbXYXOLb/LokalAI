'use strict';
// Регрессионный тест блокировки модельного хода (telegram/gate.js):
// замок НАДЁЖНО освобождается после исключения из защищённой функции,
// ходы сериализованы, отмена ожидания снимает блокировку ожидания,
// внешний держатель (другой процесс) корректно обходится.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { gate } = require('../telegram/gate');
const { DatabaseSync } = require('node:sqlite');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lokalai-gate-'));
const cleanup = () => {
  try {
    fs.rmSync(DIR, { recursive: true, force: true });
  } catch (e) {
    /* ignore */
  }
};
const lockFile = (n) => path.join(DIR, 'lock-' + n + '.sqlite');

async function main() {
  // 1) fn бросила исключение → ошибка дошла до вызывающего, замок
  //    ОСВОБОЖДЁН: следующий ход проходит без ожидания.
  {
    const file = lockFile(1);
    let caught = null;
    try {
      await gate(async () => {
        throw new Error('внезапная ошибка');
      }, { file });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught && /внезапная ошибка/.test(caught.message), 'gate: ошибка дошла до вызывающего');
    const t0 = Date.now();
    const r = await gate(async () => 42, { file });
    assert.strictEqual(r, 42);
    assert.ok(Date.now() - t0 < 5000, 'gate: замок освобождён после исключения');
  }

  // 2) Сериализация: второй ход ЖДЁТ первого (не параллелится).
  {
    const file = lockFile(2);
    let insideB = false;
    const order = [];
    const a = gate(async () => {
      order.push('A-start');
      assert.strictEqual(insideB, false, 'gate: B не начался, пока A выполняется');
      await new Promise((r) => setTimeout(r, 400));
      order.push('A-end');
      return 1;
    }, { file });
    const b = gate(async () => {
      insideB = true;
      order.push('B');
      return 2;
    }, { file });
    const [ra, rb] = await Promise.all([a, b]);
    assert.strictEqual(ra, 1);
    assert.strictEqual(rb, 2);
    assert.deepStrictEqual(order, ['A-start', 'A-end', 'B'], 'gate: строго последовательный порядок ' + JSON.stringify(order));
  }

  // 3) Отмена ожидания (AbortSignal) → 'aborted', держатель не пострадал,
  //    после отмены замок снова свободен.
  {
    const file = lockFile(3);
    const holder = gate(async () => {
      await new Promise((r) => setTimeout(r, 600));
      return 'holder-done';
    }, { file });
    await new Promise((r) => setTimeout(r, 150)); // holder уже в захвате
    const ctrl = new AbortController();
    let waiterErr = null;
    const waiter = gate(async () => 'waiter-done', { file, signal: ctrl.signal }).catch((e) => {
      waiterErr = e;
      throw e;
    });
    ctrl.abort();
    try {
      await waiter;
    } catch (e) {
      /* ожидаемо */
    }
    assert.ok(waiterErr && /aborted/.test(waiterErr.message), 'gate: ожидание отменено');
    const hr = await holder;
    assert.strictEqual(hr, 'holder-done', 'gate: держатель завершился нормально');
    const r = await gate(async () => 'free', { file });
    assert.strictEqual(r, 'free', 'gate: после отмены замок свободен');
  }

  // 4) Внешний держатель (имитация другого процесса): gate ждёт, а после
  //    ROLLBACK внешняя сторона завершилась — ход продолжается.
  {
    const file = lockFile(4);
    const other = new DatabaseSync(file);
    other.exec('PRAGMA busy_timeout=0');
    other.exec('BEGIN EXCLUSIVE');
    const t0 = Date.now();
    const done = gate(async () => 'x', { file, wait: 15000 });
    await new Promise((r) => setTimeout(r, 500));
    other.exec('ROLLBACK');
    other.close();
    const r = await done;
    assert.strictEqual(r, 'x', 'gate: дождался освобождения внешнего замка');
    assert.ok(Date.now() - t0 >= 400, 'gate: действительно ждал внешнего держателя');
  }
}

main()
  .then(() => {
    console.log('GATE-LOCK PASS');
    cleanup();
    process.exit(0);
  })
  .catch((e) => {
    console.error('GATE-LOCK FAIL:', e && e.stack ? e.stack : e);
    cleanup();
    process.exit(1);
  });
