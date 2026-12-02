'use strict';

// A single native modal at a time, even when read-only tools run concurrently.
function createApprovalQueue(getWindow, dialog) {
  let tail = Promise.resolve();
  return function confirm(options, signal) {
    return new Promise((resolve) => {
      const canceled = () => resolve({ code: 'ABORTED' });
      if (signal?.aborted) return canceled();
      signal?.addEventListener('abort', canceled, { once: true });
      const run = async () => {
        if (signal?.aborted) return canceled();
        const owner = getWindow();
        const available = () => owner && getWindow() === owner && !owner.isDestroyed() &&
          (owner.isVisible() || owner.isMinimized?.());
        if (!available()) return resolve({ code: 'APPROVAL_UNAVAILABLE' });
        const controller = new AbortController();
        const unavailable = () => {
          controller.abort();
          resolve({ code: 'APPROVAL_UNAVAILABLE' });
        };
        const abort = () => controller.abort();
        owner.on?.('closed', unavailable);
        owner.on?.('hide', unavailable);
        signal?.addEventListener('abort', abort, { once: true });
        try {
          if (signal?.aborted || controller.signal.aborted) return;
          const answer = await dialog.showMessageBox(owner, { ...options, signal: controller.signal });
          if (signal?.aborted) return canceled();
          if (controller.signal.aborted || !available()) return unavailable();
          resolve({ response: answer.response });
        } finally {
          owner.removeListener?.('closed', unavailable);
          owner.removeListener?.('hide', unavailable);
          signal?.removeEventListener('abort', abort);
        }
      };
      tail = tail.then(run).catch(() => resolve({ code: 'APPROVAL_UNAVAILABLE' }))
        .finally(() => signal?.removeEventListener('abort', canceled));
    });
  };
}

module.exports = { createApprovalQueue };
