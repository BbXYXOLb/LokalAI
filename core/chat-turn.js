'use strict';
// State machine for a single chat turn (a user question → a model answer).
//
// The key invariant that eliminates message duplication:
//   there is at most ONE active turn, and each turn produces at most
//   ONE answer element (assistant). Reasoning is rendered inside the
//   same element, and every terminal event (done/stop/error) is
//   idempotent — late deltas from an already-finished turn are ignored.
//
// Pure module (no DOM, no Electron), UMD — testable in plain Node.
function newId() {
  return 't' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

function createChatTurnManager(opts) {
  const maxTurns = (opts && opts.maxTurns) || 100; // keep at most N finished turns
  let active = null; // current turn or null
  const history = []; // finished turns (newest last)

  function turnView(t) {
    if (!t) return null;
    return {
      id: t.id,
      phase: t.phase, // 'reasoning' | 'streaming' | 'done' | 'error'
      user: t.user,
      reasoning: t.reasoning,
      assistant: t.assistant,
      usage: t.usage,
      timing: t.timing,
      error: t.error,
      resumable: t.resumable || false,
      resumed: t.resumed || null,
      startedAt: t.startedAt,
      finishedAt: t.finishedAt,
    };
  }

  const manager = {
    // --- turn lifecycle -------------------------------------------------
    // Start a new turn. If one is already active, it is finalized first
    // (so that two live answers can never exist at the same time).
    start(userText) {
      if (active) manager.finalize();
      active = {
        id: newId(),
        phase: 'reasoning',
        user: userText || '',
        reasoning: '',
        assistant: '',
        usage: null,
        timing: null,
        error: null,
        startedAt: Date.now(),
        finishedAt: null,
      };
      return turnView(active);
    },
    // Model is thinking (no answer tokens yet).
    reasoningDelta(delta) {
      if (!active || active.phase === 'done' || active.phase === 'error') return false;
      active.reasoning += delta;
      return true;
    },
    // Answer token arrived; the answer element is created exactly once.
    assistantDelta(delta) {
      if (!active || active.phase === 'done' || active.phase === 'error') return false;
      if (active.phase !== 'streaming') active.phase = 'streaming';
      active.assistant += delta;
      return true;
    },
    // Terminal: success (resolve of chat:send). Idempotent.
    done(result) {
      if (!active) return false;
      active.phase = 'done';
      active.finishedAt = Date.now();
      if (result && result.usage) active.usage = result.usage;
      if (result && result.timing) active.timing = result.timing;
      if (result && result.aborted) active.error = 'stopped';
      // Агент исчерпал лимит шагов (reason=max-steps): UI предложит
      // «Продолжить выполнение» (continue_()).
      if (result && result.resumable) active.resumable = true;
      return true;
    },
    // Terminal: user pressed Stop / emergency stop. Idempotent.
    stop() {
      if (!active) return false;
      active.phase = active.assistant ? 'done' : 'error';
      active.finishedAt = Date.now();
      active.error = active.assistant ? 'stopped' : 'aborted';
      return true;
    },
    // Terminal: network / server error. Idempotent.
    // result (необязательно): если result.resumable === true (агент —
    // максимум шагов), ход помечается как продолжаемый.
    fail(message, result) {
      if (!active) return false;
      active.phase = 'error';
      active.finishedAt = Date.now();
      active.error = message || 'error';
      if (result && result.resumable) active.resumable = true;
      return true;
    },
    // Повторный ход после «максимум шагов агента» (result.resumable ===
    // true). Запускает новый ход, помеченный resumed (id предыдущего), —
    // UI не создаёт новое сообщение пользователя. Пока ход активен или
    // предыдущий ход не resumable — no-op (возврат false). Каждый ход
    // продолжается не более одного раза.
    continue_() {
      if (active) return false;
      const prev = history[history.length - 1];
      if (!prev || !prev.resumable) return false;
      prev.resumable = false;
      active = {
        id: newId(),
        phase: 'reasoning',
        user: prev.user,
        reasoning: '',
        assistant: '',
        usage: null,
        timing: null,
        error: null,
        startedAt: Date.now(),
        finishedAt: null,
        resumed: prev.id,
      };
      return true;
    },
    // Common finalizer: moves the turn to history, resets the manager.
    // force=true finalizes even if the turn is "in flight" — used when a
    // new turn starts before the previous one settled (UI must not show
    // two live answers).
    finalize(result, opts) {
      if (!active) return null;
      const force = !!(opts && opts.force);
      if (!force && (active.phase === 'done' || active.phase === 'error')) {
        // already finalized by done()/stop()/fail()
      } else if (active.phase === 'done' || active.phase === 'error') {
        // no-op
      } else {
        // force-finalize an in-flight turn
        active.phase = active.assistant ? 'done' : 'error';
        active.finishedAt = Date.now();
        if (active.assistant && !(opts && opts.dropped)) active.error = active.error || null;
        if (!active.assistant && !(opts && opts.dropped)) active.error = active.error || 'aborted';
      }
      const t = active;
      active = null;
      history.push(t);
      while (history.length > maxTurns) history.shift();
      return turnView(t);
    },
    // --- state -----------------------------------------------------------
    isActive() {
      return active !== null;
    },
    activeTurn() {
      return turnView(active);
    },
    lastTurn() {
      return active ? turnView(active) : history.length ? turnView(history[history.length - 1]) : null;
    },
    // True while the UI must render a live answer element.
    needsLiveElement() {
      return !!(active && (active.phase === 'reasoning' || active.phase === 'streaming'));
    },
    // Status line for the status bar (single source of truth).
    status() {
      if (!active) return 'idle';
      if (active.phase === 'reasoning') return 'reasoning';
      if (active.phase === 'streaming') return 'streaming';
      if (active.phase === 'done') return active.error === 'stopped' ? 'stopped' : 'done';
      return 'error';
    },
    history() {
      return history.map(turnView);
    },
    reset() {
      active = null;
      history.length = 0;
    },
    _state() {
      // internal access for tests/debug
      return { active, history };
    },
  };

  return manager;
}

// UMD export
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { createChatTurnManager };
}
if (typeof window !== 'undefined') {
  window.ChatTurn = { createChatTurnManager };
}