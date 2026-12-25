'use strict';

const { randomUUID, createHash } = require('node:crypto');
const { actionHash } = require('./loop-guard');
const { outcome, toolFailure } = require('./tools/contracts');

function policyKey(scope, contract) {
  return JSON.stringify([scope?.id, scope?.permissions?.(), scope?.terminalPolicy?.(),
    scope?.devImage?.(), scope?.devOnline?.(), scope?.commandRevision?.(), scope?.androidPolicy?.(), contract]);
}

// Interactive refusals and unavailable windows can be retried on explicit resume.
// Persist only deterministic refusals, never a positive authorization.
// Reading evidence does not invalidate a prior external effect, including
// after SQLite reload. Keep this independent of parallel scheduling flags.
const observation = /^(?:fs\.(?:read|list|search)|system\.(?:environment|which)|data\.(?:read|search|list)|delegate\..+)$/;
const deterministic = new Set(['INVALID_TOOL_ARGUMENTS','COMMAND_SYNTAX','COMMAND_POLICY',
  'TOOL_DENIED','TERMINAL_SCOPE','PROJECT_SCOPE']);

// Entries travel with the owning SQLite snapshot. No arguments, secrets or outputs.
function actionJournal({ owner, save, policy = () => '', peers = [], checkpointed = false }) {
  const entries = owner.actions ??= [];
  const denied = new Map();
  const awaitingHistory = new Set();
  // Only the invocation that produced the response may acknowledge it. If the
  // process exits between tool completion and saving a full tool batch, its
  // previous history must not cause another dispatch of the same operation.
  function checkpoint(commit) {
    for (const entry of awaitingHistory) delete entry.awaitingHistory;
    try { commit(); }
    catch (error) {
      for (const entry of awaitingHistory) entry.awaitingHistory = true;
      throw error;
    }
    awaitingHistory.clear();
  }
  function begin(name, args, executor) {
    const key = actionHash(name, args);
    const unresolved = entry => entry.key === key && (entry.state === 'pending' || entry.state === 'unknown' || entry.awaitingHistory && !awaitingHistory.has(entry));
    const previous = entries.findLast(unresolved) || peers.filter(peer => peer !== owner)
      .map(peer => peer.actions?.findLast(unresolved)).find(Boolean);
    if (previous) return { prior:previous.id, refusal: { ok:false, code:'EFFECT_UNKNOWN',
      error:'Результат предыдущего вызова неизвестен. Сверь состояние другим инструментом. Не повторяй действие вслепую.' } };
    const scope = createHash('sha256').update(policy(name)).digest('hex');
    const refusal = denied.get(key);
    if (refusal && scope === refusal.scope) return { prior:refusal.id, refusal: { ...refusal.call, repeated:true } };
    const last = entries.findLast(entry => entry.key === key);
    // A handback is not a request to repeat the effect. The prior receipt
    // remains authoritative until another operation changes the workspace.
    if (last?.executor && last.state === 'completed' && last.scope === scope &&
        last === entries.findLast(e=>e.state === 'completed' && !observation.test(e.name))) {
      return {prior:last.id, refusal:{ok:false,repeated:true,code:'ALREADY_EXECUTED',
        error:'Внешний исполнитель уже выполнил действие. Проверь результат другим инструментом.'}};
    }
    if (last?.state === 'failed' && last.scope === scope && deterministic.has(last.code)) {
      return { prior:last.id, refusal:{ ok:false, repeated:true, code:last.code, recoverable:last.recoverable,
        error:'Вызов уже отклонён (' + last.code + '). Аргументы и условия не изменились. Исправь вызов или выбери разрешённую альтернативу.' } };
    }
    const entry = { id:randomUUID(), name, key, scope, state:'pending', at:Date.now() };
    if (executor) entry.executor = executor;
    entries.push(entry);
    save();
    return { entry, scope };
  }
  function finish({entry, scope}, call) {
    if (!entry) return;
    entry.state = call.code === 'EFFECT_UNKNOWN' || call.result?.uncertain ? 'unknown' : call.ok ? 'completed' : call.phase === 'runtime' ? 'unknown' : 'failed';
    if (checkpointed && entry.state === 'completed') {
      entry.awaitingHistory = true;
      awaitingHistory.add(entry);
    }
    entry.code = call.code;
    entry.recoverable = !!call.recoverable;
    entry.phase = call.phase;
    entry.source = call.source;
    if (call.result?.jobId) entry.jobId = call.result.jobId;
    if (['validation','syntax','policy'].includes(call.phase)) denied.set(entry.key, { scope, call, id:entry.id });
    else denied.delete(entry.key);
    // Retain unresolved effects across restarts even after the diagnostic tail rolls over.
    while (entries.length > 80) {
      const index = entries.findIndex(row => !row.awaitingHistory && (row.state === 'completed' || row.state === 'failed'));
      if (index === -1) break;
      entries.splice(index, 1);
    }
    save();
  }
  async function invoke(name, args, execute) {
    const action = begin(name,args);
    let response;
    try { response = action.refusal || await execute(); }
    catch (error) { response = toolFailure(error); }
    const call = outcome(response);
    finish(action, call);
    return { ...call, actionId: action.entry?.id || action.prior };
  }
  return { begin, finish, invoke, checkpoint };
}

module.exports = { actionJournal, policyKey };
