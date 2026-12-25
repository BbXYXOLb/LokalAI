'use strict';

const { createHash } = require('node:crypto');
const { actionHash, normalizeArgs } = require('./loop-guard');
const digest = (value) => createHash('sha256').update(value).digest('hex');

function meaning(text) {
  const clean = text.toLowerCase();
  const topics = [
    [/перемен|контекст.*(?:страниц|браузер)|window\.|javascript|variable/, 'browser-data'],
    [/вклад|tab\b|страниц|навигац|navigation/, 'navigation'],
    [/потер|недоступ|исчез|отсутств|missing|undefined|unavailable|destroy/, 'unavailable'],
    [/заново|повтор|снова|recollect|rescrap|again|пересоб/, 'repeat-collection'],
    [/восстанов|сохран|checkpoint|recover|persist/, 'recovery'],
  ].filter(([pattern]) => pattern.test(clean)).map(([, topic]) => topic);
  const words = [...new Set(clean.match(/[\p{L}\p{N}_]{5,}/gu) || [])].map((word) => word.slice(0, 5));
  return { topics, words: [...new Set(words)].slice(0, 80) };
}

function similar(first, second) {
  const common = (a, b) => a.filter((word) => b.includes(word)).length;
  return first.topics.length >= 3 && second.topics.length >= 3 &&
      common(first.topics, second.topics) / Math.max(first.topics.length, second.topics.length) >= 0.75 ||
    first.words.length >= 5 && second.words.length >= 5 &&
      common(first.words, second.words) / Math.max(first.words.length, second.words.length) >= 0.65;
}

function classify(name, call) {
  if (call.code === 'EXHAUSTED_STRATEGY') return null;
  if (call.ok && !call.result?.unchanged) return null;
  if (call.result?.unchanged) return 'unchanged';
  const error = String(call.error || '');
  if (/неизвестный инструмент|unknown tool/i.test(error)) return 'tool-unavailable';
  if (/is not defined|undefined|переменной нужен массив|execution context was destroyed|cannot read properties of null/i.test(error) &&
      name.startsWith('browser.')) return 'browser-data-unavailable';
  if (/вкладка агента отсутствует|target (?:page|closed)|page has been closed/i.test(error)) return 'tab-unavailable';
  if (call.code === 'ACCESS_DENIED' || call.blocker) return null; // Existing permission flow owns these.
  return null; // A transient failure can still be retried.
}

function createStrategies({ state = {}, save = () => {} } = {}) {
  const entries = Array.isArray(state.entries) ? state.entries.slice(-60) : [];
  const evidence = new Set(state.evidence || []);
  const completed = Array.isArray(state.completed) ? state.completed.slice(-20) : [];
  let revision = state.revision || 0;
  let browserRevision = state.browserRevision || 0;
  const isBrowserFailure = (reason) => ['browser-data-unavailable', 'tab-unavailable'].includes(reason);
  const stillApplies = (entry) => isBrowserFailure(entry.reason) ? entry.browserRevision === browserRevision : entry.revision === revision;
  let thoughts = [];
  let recoveredAt = -1;
  let rejected = false;
  function persist() { save({ entries: entries.slice(), completed: completed.slice(), evidence: [...evidence].slice(-256), revision, browserRevision }); }
  function report(name, args, call, actionId) {
    const reason = classify(name, call);
    if (reason) {
      entries.push({ tool: name, actionId, attempt: actionHash(name, args), reason, revision, browserRevision });
      if (entries.length > 60) entries.shift();
      persist();
    }
    const result = call.result;
    if (call.ok && !result?.unchanged &&
        (result?.exit === undefined || result.exit === 0) &&
        (!Object.hasOwn(result || {}, 'newItems') || result.items?.length) &&
        (!Object.hasOwn(result || {}, 'count') || result.count > 0) &&
        (!(name === 'data.save' || name === 'browser.persist') || result.added || result.updated)) {
      const stable = result && typeof result === 'object' && !Array.isArray(result)
        ? Object.fromEntries(Object.entries(result).filter(([key]) => !['ms', 'at', 'jobId', 'cached', 'saved'].includes(key))) : result;
      const hash = digest(name + '\0' + normalizeArgs(stable));
      if (!evidence.has(hash)) {
        evidence.add(hash);
        completed.push({ tool: name, actionId, attempt: actionHash(name, args), outcome: 'confirmed',
          ...(Number.isSafeInteger(result?.total) ? { total: result.total } : {}),
          ...(Number.isSafeInteger(result?.count) ? { count: result.count } : {}) });
        if (completed.length > 20) completed.shift();
        revision++;
        if (/^browser\.(?:goto|eval|click|type|tabs\.(?:create|switch|close))$/.test(name)) browserRevision++;
        thoughts = [];
        rejected = false;
        persist();
      }
    }
  }
  return {
    report,
    reject(name, args) {
      const id = actionHash(name, args);
      const old = entries.find((entry) => entry.attempt === id && stillApplies(entry));
      if (old) rejected = true;
      return old;
    },
    reasoning(text) {
      if (typeof text !== 'string' || text.trim().length < 40) return false;
      const signature = meaning(text.slice(0, 8000));
      const repeated = thoughts.some((previous) => similar(previous, signature));
      thoughts = [...thoughts.slice(-5), signature];
      return repeated;
    },
    needsRecovery() { return rejected; },
    consumeRecovery() {
      if (recoveredAt === revision) return false;
      recoveredAt = revision;
      rejected = false;
      thoughts = [];
      return true;
    },
    confirmed() { return completed.slice(-8).map(({ tool, outcome, total, count }) => ({ tool, outcome, total, count })); },
    facts() { return entries.filter(stillApplies).map(({ tool, reason }) => ({ tool, reason })).slice(-8); },
  };
}

module.exports = { createStrategies };
