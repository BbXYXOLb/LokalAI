'use strict';

const { createHash } = require('node:crypto');

const fingerprint = (type, path, hash) => createHash('sha256').update(JSON.stringify([type, path, hash])).digest('hex');

function createProgressGuard(task, { limit, recoveries, save }) {
  const seen = new Set([...(task.progressEvidence || []), ...(task.checkpoint || []).map(({ type, path, hash }) => fingerprint(type, path, hash))]);
  let stagnant = 0;
  let retries = 0;
  let repairUsed = false;
  let round;
  let requested = false;
  function flush() {
    if (!round) return;
    // Transport and stream repairs have their own bounded retry paths in createAgent.
    const approval = round.tools.some(t=>t.code==='APPROVAL_REQUIRED');
    const interrupted = approval || (round.response === 'argument-part' && !round.tools.length) || ['model-error', 'reasoning-limit', 'repetition', 'aborted', 'invalid-call', 'generation-budget', 'length', 'empty'].includes(round.response);
    round.cause = round.fresh.length ? 'progress' : approval ? 'permission' : interrupted ? round.response :
      round.tools.length && round.tools.every(t => t.outcome === 'runtime') ? 'runtime' :
      round.tools.some(t => t.outcome === 'permission') ? 'permission' :
      round.tools.some(t => t.outcome === 'syntax') ? 'syntax' :
      round.tools.some(t => t.outcome === 'arguments') ? 'arguments' :
      round.tools.some(t => t.outcome === 'unavailable') ? 'unavailable' :
      round.tools.some(t => t.outcome === 'docker-create') ? 'docker-create' :
      round.tools.some(t => t.outcome === 'timeout') ? 'timeout' :
      round.tools.some(t => t.outcome === 'error' || t.outcome === 'failed-exit') ? 'tool-error' :
      round.repeated.length ? 'repeated' : round.tools.length ? 'no-new-data' : 'no-action';
    const recovery = retries;
    if (round.fresh.length) {
      repairUsed = false;
      stagnant = retries = 0;
      requested = false;
    } else if (!interrupted && !repairUsed && round.tools.some(t => t.recoverable) &&
        (['syntax', 'arguments'].includes(round.cause) || round.tools.some(t => t.code === 'PROJECT_SCOPE' && t.recoverable))) {
      // One corrective turn per streak. A rejected request is never evidence.
      repairUsed = round.repair = true;
    } else if (!interrupted && round.cause !== 'runtime') stagnant++;
    task.progressDiagnostics = [...(task.progressDiagnostics || []), {
      ...round, stagnant, limit, recovery,
    }].slice(-60);
    round = null;
    save();
  }
  return {
    flush,
    exhausted() { return (requested || stagnant >= limit) && retries >= recoveries; },
    record(type, path, hash) {
      const key = fingerprint(type, path, hash);
      if (seen.has(key)) {
        if (round && !round.repeated.includes(type)) round.repeated.push(type);
        return false;
      }
      seen.add(key);
      task.progressEvidence = [...seen].slice(-2048);
      if (round && !round.fresh.includes(type)) round.fresh.push(type);
      return true;
    },
    fault(detail) { if (round?.request) round.request.argumentFault = detail; },
    request(details) { if (round) round.request = details; },
    tool(name, outcome, code, recoverable, detail, actionId, source) {
      if (round && round.tools.length < 24) round.tools.push({ name, outcome, actionId, source, ...(recoverable ? { recoverable: true } : {}), ...(detail ? { detail } : {}),
        ...(/^[A-Z_]{2,48}$/.test(code) ? { code } : {}) });
    },
    response(kind) { if (round) round.response = kind; },
    requestRecovery() {
      if (retries >= recoveries) return false;
      requested = true;
      return true;
    },
    next(advised = false) {
      flush();
      // One local attempt with new advice; keep the evidence and recovery budget.
      if (advised) { requested = false; stagnant = 0; }
      let recovery = false;
      if (requested || stagnant >= limit) {
        requested = false;
        if (retries >= recoveries) {
          task.progressStop = { reason: 'PROJECT_NO_PROGRESS', cause: task.progressDiagnostics.at(-1)?.cause, stagnant, limit, recoveries: retries };
          save();
          throw Object.assign(new Error('Лимит запросов без полезного действия'), { code: 'PROJECT_NO_PROGRESS', progressCause: task.progressStop.cause });
        }
        retries++;
        stagnant = 0;
        recovery = true;
      }
      delete task.progressStop;
      round = { query: (task.progressQueries || 0) + 1, fresh: [], repeated: [], tools: [], response: 'pending' };
      task.progressQueries = round.query;
      return recovery;
    },
  };
}

module.exports = { createProgressGuard };
