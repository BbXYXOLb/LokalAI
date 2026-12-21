'use strict';

const maxPeriod = 8192;
const windowSize = maxPeriod * 3;

function repeatedTail(text) {
  if (text.length < 72) return false;
  const marker = text.slice(-12);
  for (let index = text.lastIndexOf(marker, text.length - 24); index >= 0;) {
    const period = text.length - 12 - index;
    const copies = period >= 96 ? 3 : 6;
    if (period > maxPeriod) return false;
    if (period * copies <= text.length && text.endsWith(text.slice(-period).repeat(copies))) return true;
    if (!index) break;
    index = text.lastIndexOf(marker, index - 1);
  }
  return false;
}

function createLoopDetector() {
  let tail = '';
  let unchecked = 0;
  let normalized = 0;
  function check(final = false) {
    if (tail.length < 72 || (!final && unchecked < 24)) return false;
    normalized += unchecked;
    unchecked = 0;
    if (repeatedTail(tail)) return true;
    // OpenAI streaming provides text fragments, not tokenizer IDs. Match
    // word/punctuation sequences too, so differences in whitespace do not mask loops.
    if (!final && normalized < 96) return false;
    normalized = 0;
    const units = tail.match(/[\p{L}\p{M}\p{N}_]+|[^\s]/gu) || [];
    return units.length >= 18 && repeatedTail(units.join(' ') + ' ');
  }
  return {
    add(delta) {
      for (let start = 0; start < delta.length; start += 24) {
        const part = delta.slice(start, start + 24);
        tail = (tail + part).slice(-windowSize);
        unchecked += part.length;
        if (check()) return true;
      }
      return false;
    },
    finish: () => check(true),
  };
}

function repeated(text) {
  if (typeof text !== 'string') return false;
  const detector = createLoopDetector();
  return detector.add(text) || detector.finish();
}

function retrySampling(options, attempt) {
  if (!attempt) return options;
  return { ...options, temperature: Math.min(1.3, (options.temperature ?? .7) + .15 * attempt),
    topP: Math.max(.65, (options.topP ?? .95) - .07 * attempt),
    repeatPenalty: Math.min(1.6, (options.repeatPenalty ?? 1.1) + .1 * attempt), seed: -1 };
}

function outputCut(reply) {
  return (reply.toolDiagnostic?.finish === 'length' || reply.finishReason === 'length') &&
    !!(reply.toolCalls?.length || reply.toolDiagnostic || reply.structuredOutput);
}

function badToolBatch(reply) {
  if (reply.finishReason === 'incomplete-tool-call' || reply.finishReason === 'tool_calls' && !reply.toolCalls?.length) return true;
  if (!Array.isArray(reply.toolCalls) || !reply.toolCalls.length) return false;
  const ids = reply.toolCalls.filter((t) => t?.id).map((t) => t.id);
  return (new Set(ids).size < ids.length || reply.finishReason === 'length' || reply.toolCalls.some((t) => !t?.name ||
      !t.arguments || Array.isArray(t.arguments) || typeof t.arguments !== 'object'));
}

module.exports = { createLoopDetector, repeated, retrySampling, badToolBatch, outputCut };
