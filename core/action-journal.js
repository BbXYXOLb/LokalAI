'use strict';

const { randomUUID } = require('node:crypto');
const { actionHash } = require('./loop-guard');

// Entries travel with the owning SQLite snapshot. No arguments, secrets or outputs.
function actionJournal({ owner, save, policy = () => '' }) {
  const entries = owner.actions ??= [];
  const denied = new Map();
  function begin(name, args) {
    const key = actionHash(name, args);
    const previous = entries.findLast(entry => entry.key === key &&
      (entry.state === 'pending' || entry.state === 'unknown'));
    if (previous) return { refusal: { ok:false, code:'EFFECT_UNKNOWN',
      error:'Результат предыдущего вызова неизвестен. Сверь состояние другим инструментом. Не повторяй действие вслепую.' } };
    const scope = policy(name);
    const refusal = denied.get(key);
    if (refusal && scope === refusal.scope) return { refusal: { ...refusal.call, repeated:true } };
    const entry = { id:randomUUID(), name, key, state:'pending', at:Date.now() };
    entries.push(entry);
    save();
    return { entry, scope };
  }
  function finish({entry, scope}, call) {
    if (!entry) return;
    entry.state = call.ok ? 'completed' : call.phase === 'runtime' || call.result?.uncertain ? 'unknown' : 'failed';
    entry.code = call.code;
    entry.phase = call.phase;
    entry.source = call.source;
    if (call.result?.jobId) entry.jobId = call.result.jobId;
    if (['validation','syntax','policy'].includes(call.phase)) denied.set(entry.key, { scope, call });
    // Retain unresolved effects across restarts even after the diagnostic tail rolls over.
    while (entries.length > 80) {
      const index = entries.findIndex(row => row.state === 'completed' || row.state === 'failed');
      if (index === -1) break;
      entries.splice(index, 1);
    }
    save();
  }
  return { begin, finish };
}

module.exports = { actionJournal };
