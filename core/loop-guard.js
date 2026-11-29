'use strict';
// Защита от зацикливания агентного цикла (ARCHITECTURE.md §6).
//
// Правила:
//   - хэш действия: sha1(tool + нормализованные аргументы) — порядок ключей
//     не влияет;
//   - одно и то же действие подряд > maxSameActionRepeats раз → стоп;
//   - повторный результат (состояние не меняется) > maxSameResultRepeats
//     раз для одного действия → сигнал;
//   - общее число шагов > maxLoops → стоп.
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

function resultHash(result) {
  return crypto.createHash('sha1').update(normalizeArgs(result)).digest('hex');
}

function createLoopGuard(opts) {
  const maxSameActionRepeats = (opts && opts.maxSameActionRepeats) || 3;
  const maxLoops = (opts && opts.maxLoops) || 25;
  const maxSameResultRepeats = (opts && opts.maxSameResultRepeats) || maxSameActionRepeats;

  let total = 0;
  let lastActionHash = null;
  let lastActionCount = 0;
  const actionTotals = Object.create(null); // hash -> всего вызовов
  let lastResultKey = null; // actionHash + resultHash
  let lastResultCount = 0;
  const verdicts = [];

  // Проверка одного шага агентного цикла.
  // action: { tool|name, args } ; result: результат (необязательно).
  // Возвращает { ok, reason, step, repeatCount, total }
  //   ok=false → цикл должен остановиться (reason: 'same-action-repeated'
  //   | 'max-loops'); ok=true, reason='repeated-result' → мягкий сигнал
  //   (модели стоит сменить стратегию), цикл может продолжить.
  function check(action, result) {
    total++;
    const name = action && (action.tool || action.name);
    const hash = actionHash(name, action && action.args);
    if (hash === lastActionHash) lastActionCount++;
    else {
      lastActionHash = hash;
      lastActionCount = 1;
    }
    actionTotals[hash] = (actionTotals[hash] || 0) + 1;

    let ok = true;
    let reason = 'ok';
    if (total > maxLoops) {
      ok = false;
      reason = 'max-loops';
    } else if (lastActionCount > maxSameActionRepeats) {
      ok = false;
      reason = 'same-action-repeated';
    } else if (result !== undefined && result !== null) {
      const rhash = resultHash(result);
      const key = hash + '\0' + rhash;
      if (key === lastResultKey) lastResultCount++;
      else {
        lastResultKey = key;
        lastResultCount = 1;
      }
      if (lastResultCount > maxSameResultRepeats) {
        reason = 'repeated-result';
      }
    }
    const v = { ok, reason, step: total, repeatCount: lastActionCount, total, hash, action: name };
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
      for (const k in actionTotals) delete actionTotals[k];
      lastResultKey = null;
      lastResultCount = 0;
      verdicts.length = 0;
    },
    stats() {
      return {
        total,
        lastActionHash,
        lastActionCount,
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