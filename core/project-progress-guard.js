'use strict';

const { createHash } = require('node:crypto');

const fingerprint = (type, path, hash) => createHash('sha256').update(JSON.stringify([type, path, hash])).digest('hex');

function createProgressGuard(task, { limit, recoveries, save }) {
  const seen = new Set([...(task.progressEvidence || []), ...(task.checkpoint || []).map(({ type, path, hash }) => fingerprint(type, path, hash))]);
  let stagnant = 0;
  let retries = 0;
  let round;
  let requested = false;
  function flush() {
    if (!round) return;
    stagnant = round.fresh.length ? 0 : stagnant + 1;
    task.progressDiagnostics = [...(task.progressDiagnostics || []), {
      ...round, stagnant, limit, recovery: retries,
    }].slice(-60);
    round = null;
    save();
  }
  return {
    flush,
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
    tool(name, outcome) {
      if (round && round.tools.length < 24) round.tools.push({ name, outcome });
    },
    response(kind) { if (round) round.response = kind; },
    requestRecovery() {
      if (retries >= recoveries) return false;
      requested = true;
      return true;
    },
    next() {
      flush();
      let recovery = false;
      if (requested || stagnant >= limit) {
        requested = false;
        if (retries >= recoveries) {
          task.progressStop = { reason: 'PROJECT_NO_PROGRESS', stagnant, limit, recoveries: retries };
          save();
          throw Object.assign(new Error('Лимит запросов без полезного действия'), { code: 'PROJECT_NO_PROGRESS' });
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
