'use strict';
// Защита от зацикливания агентного цикла (ARCHITECTURE.md §6).
//
// Лимит ОБЩЕГО числа шагов ведёт агентный цикл (core/agent.js,
// maxAgentSteps) — guard отвечает только за НАСТОЯЩЕЕ зацикливание:
//   - хэш действия: sha1(tool + нормализованные аргументы) — порядок ключей
//     не влияет;
//   - одно и то же действие > maxSameActionRepeats раз подряд
//     БЕЗ ИЗМЕНЕНИЯ результата (состояние не меняется) → стоп
//     (same-action-repeated). Успешные действия, которые каждый раз
//     возвращают новый результат (прогресс), зацикливанием НЕ считаются;
//     нет результата (null/undefined) — прогресс не подтверждён,
//     считаем повтором (сохраняет старое защитное поведение).
//   - циклические последовательности с неизменяющимися результатами
//     (A-B-A-B, A-B-C-A-B-C, период 2-4) → стоп (action-cycle);
//   - повторный результат (состояние не меняется) > maxSameResultRepeats
//     раз для одного действия → мягкий сигнал (repeated-result);
//   - maxLoops — опциональный общий лимит шагов guard'ом; 0/undefined
//     = выключен (по умолчанию; агент передаёт maxLoops: 0, т.к. общий
//     лимит шагов у него свой — maxAgentSteps).
//
// Чистый модуль (только crypto), UMD — тестируется в Node.
const crypto = require('crypto');

function normalizeArgs(args) {
  if (args == null) return '';
  try {
    const sorted = (obj) => {
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const out = {};
        for (const k of Object.keys(obj).sort()) out[k] = sorted(obj[k]);
        return out;
      }
      if (obj && typeof obj === 'object' && Array.isArray(obj)) return obj.map(sorted);
      return obj;
    };
    return JSON.stringify(sorted(args));
  } catch (e) {
    return String(args);
  }
}

function actionHash(tool, args) {
  return crypto.createHash('sha1').update(String(tool) + '\0' + normalizeArgs(args)).digest('hex');
}

// null/undefined → null (нет результата — прогресс не подтверждён).
function resultHash(result) {
  if (result === undefined || result === null) return null;
  return crypto.createHash('sha1').update(normalizeArgs(result)).digest('hex');
}

// Циклическая последовательность: последние 2*p записей повторяются с
// периодом p (p = 2..4): A-B-A-B, A-B-C-A-B-C и т.п. Сравниваются пары
// (хэш действия, хэш результата): если результаты меняются — прогресс,
// не цикл. Постоянная серия (все записи одинаковы) — это не чередование,
// а повтор: им управляет noProgress / maxSameActionRepeats, поэтому в
// окне цикла должно быть минимум два разных действия.
// seq: [{ h, r }], r — hash действия или null.
function detectCycle(seq) {
  for (const p of [2, 3, 4]) {
    const w = 2 * p;
    if (seq.length < w) continue;
    const start = seq.length - w;
    let distinct = 0;
    for (let i = start; i < seq.length; i++) {
      let seen = false;
      for (let j = start; j < i; j++) {
        if (seq[j].h === seq[i].h) {
          seen = true;
          break;
        }
      }
      if (!seen) distinct++;
    }
    if (distinct < 2) continue;
    let cyc = true;
    for (let i = 0; i < w; i++) {
      const a = seq[start + i];
      const b = seq[start + i % p];
      if (a.h !== b.h || a.r !== b.r) {
        cyc = false;
        break;
      }
    }
    if (cyc) return p;
  }
  return null;
}

const CYCLE_HISTORY = 16; // последних пар достаточно для периодов 2-4

function createLoopGuard(opts) {
  const maxSameActionRepeats = (opts && opts.maxSameActionRepeats) || 3;
  // 0 = выключен: общий лимит шагов ведёт агентный цикл (maxAgentSteps).
  const maxLoops = opts && opts.maxLoops != null ? opts.maxLoops : 0;
  const maxSameResultRepeats = (opts && opts.maxSameResultRepeats) || maxSameActionRepeats;

  let total = 0;
  let lastActionHash = null;
  let lastActionCount = 0; // подряд одно действие (статистика)
  let lastActionNoProgress = 0; // подряд одно действие БЕЗ нового результата
  let lastActionResult = null; // результат предыдущего шага в серии
  const actionTotals = Object.create(null); // hash -> всего вызовов
  let lastResultKey = null; // actionHash + resultHash
  let lastResultCount = 0;
  const seq = []; // последние { h, r } для детекции циклов
  const verdicts = [];

  // Проверка одного шага агентного цикла.
  // action: { tool|name, args } ; result: результат (необязательно).
  // Возвращает { ok, reason, step, repeatCount, noProgress, total, period }
  //   ok=false → цикл должен остановиться (reason: 'same-action-repeated'
  //   | 'action-cycle' | 'max-loops'); ok=true, reason='repeated-result'
  //   → мягкий сигнал (модели стоит сменить стратегию), цикл может продолжить.
  function check(action, result) {
    total++;
    const name = action && (action.tool || action.name);
    const hash = actionHash(name, action && action.args);
    const rhash = resultHash(result);

    if (hash === lastActionHash) {
      lastActionCount++;
      actionTotals[hash] = (actionTotals[hash] || 0) + 1;
      // Прогресс = результат действия изменился (состояние меняется).
      const sameResult = rhash != null && lastActionResult != null && rhash === lastActionResult;
      const noResult = rhash == null && lastActionResult == null;
      if (sameResult || noResult) lastActionNoProgress++;
      else lastActionNoProgress = 1;
    } else {
      lastActionHash = hash;
      lastActionCount = 1;
      lastActionNoProgress = 1;
      actionTotals[hash] = (actionTotals[hash] || 0) + 1;
    }
    lastActionResult = rhash;
    seq.push({ h: hash, r: rhash });
    if (seq.length > CYCLE_HISTORY) seq.shift();

    let ok = true;
    let reason = 'ok';
    let period = null;
    if (maxLoops > 0 && total > maxLoops) {
      ok = false;
      reason = 'max-loops';
    } else if (lastActionNoProgress > maxSameActionRepeats) {
      ok = false;
      reason = 'same-action-repeated';
    } else {
      period = detectCycle(seq);
      if (period) {
        ok = false;
        reason = 'action-cycle';
      }
    }
    let soft = null;
    if (rhash != null) {
      const key = hash + '\0' + rhash;
      if (key === lastResultKey) lastResultCount++;
      else {
        lastResultKey = key;
        lastResultCount = 1;
      }
      if (lastResultCount > maxSameResultRepeats) soft = 'repeated-result';
    }
    const v = {
      ok,
      reason: ok ? (soft || 'ok') : reason,
      step: total,
      repeatCount: lastActionCount,
      noProgress: lastActionNoProgress,
      total,
      period: period,
      hash,
      action: name,
    };
    verdicts.push(v);
    if (verdicts.length > 500) verdicts.shift();
    return v;
  }

  return {
    check,
    reset() {
      total = 0;
      lastActionHash = null;
      lastActionCount = 0;
      lastActionNoProgress = 0;
      lastActionResult = null;
      for (const k in actionTotals) delete actionTotals[k];
      lastResultKey = null;
      lastResultCount = 0;
      seq.length = 0;
      verdicts.length = 0;
    },
    stats() {
      return {
        total,
        lastActionHash,
        lastActionCount,
        lastActionNoProgress,
        actionTotals,
        lastResultCount,
      };
    },
    verdicts() {
      return verdicts.slice();
    },
  };
}

module.exports = { createLoopGuard, actionHash, resultHash, normalizeArgs };

if (typeof window !== 'undefined') {
  window.LoopGuard = module.exports;
}