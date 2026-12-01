'use strict';
// Терминал: одноразовые команды через child_process (ARCHITECTURE.md §8).
// Интерактивные сессии (node-pty) — позже; здесь только run(cmd) → {stdout,stderr,exit}.
const path = require('path');
const { exec } = require('child_process');

function isBlocked(cmd, patterns) {
  const c = ' ' + String(cmd).replace(/\s+/g, ' ').trim() + ' ';
  for (const p of patterns || []) {
    if (!p) continue;
    if (c.toLowerCase().includes(String(p).toLowerCase())) return p;
  }
  return null;
}

function createTerminalTools(opts = {}) {
  const sandboxRoot = opts.sandboxRoot || 'data/projects';
  const timeoutMs = opts.timeoutMs || 60000;
  const maxOutputChars = opts.maxOutputChars || 20000;
  const blockedPatterns = opts.blockedPatterns || [];
  const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/bash';

  function trimOutput(s) {
    const str = String(s == null ? '' : s);
    if (str.length <= maxOutputChars) return str;
    return str.slice(0, maxOutputChars) + '\n…(обрезано, всего ' + str.length + ' символов)';
  }

  const runCmd = (args) =>
    new Promise((resolve) => {
      const cmd = String((args && args.cmd) || '').trim();
      const cwd = opts.check ? opts.check(args?.cwd || '.', 'terminal') : args && args.cwd ? path.resolve(args.cwd) : path.resolve(sandboxRoot);
      if (opts.check) opts.check(cwd, 'git');
      opts.protect?.(cwd, 'terminal');
      const t0 = Date.now();
      exec(
        cmd,
        {
          cwd,
          shell,
          timeout: timeoutMs,
          maxBuffer: 8 * 1024 * 1024,
          windowsHide: true,
          ...(opts.signal ? { signal: opts.signal } : {}),
        },
        (error, stdout, stderr) => {
          if (error) {
            const timedOut = error.killed || /timeout/i.test(String(error.message));
            if (timedOut) {
              resolve({ stdout: trimOutput(stdout), stderr: trimOutput(stderr), exit: null, ms: Date.now() - t0, timeout: true });
              return;
            }
            resolve({
              stdout: trimOutput(stdout),
              stderr: trimOutput(stderr),
              exit: error.code != null ? Number(error.code) : 1,
              ms: Date.now() - t0,
            });
            return;
          }
          resolve({ stdout: trimOutput(stdout), stderr: trimOutput(stderr), exit: 0, ms: Date.now() - t0 });
        }
      );
    });

  return [
    {
      name: 'terminal.run',
      description:
        'Выполнить одну команду в shell (cmd на Windows, bash в Linux-WSL). Команда одноразовая, не интерактивная. cwd по умолчанию — песочница.',
      inputSchema: {
        type: 'object',
        properties: {
          cmd: { type: 'string', description: 'Команда' },
          cwd: { type: 'string', description: 'Каталог выполнения (по умолчанию песочница)' },
        },
        required: ['cmd'],
      },
      run(args) {
        const blocked = isBlocked(args.cmd, blockedPatterns);
        if (blocked) throw new Error('команда заблокирована паттерном: ' + blocked);
        return runCmd(args);
      },
    },
  ];
}

module.exports = { createTerminalTools, isBlocked };