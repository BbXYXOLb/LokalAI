'use strict';
// Терминал: одноразовые команды через child_process (ARCHITECTURE.md §8).
// Интерактивные сессии (node-pty) — позже; здесь только run(cmd) → {stdout,stderr,exit}.
const path = require('path');
const { exec, execFile } = require('child_process');
const { safeCommand, runLiteralSearch } = require('./safe-terminal');
const { runVersion, which } = require('./system');
const { snapshot } = require('./isolated-project');
const { runIsolatedTest } = require('./isolated-test');
const { readCheckedFile } = require('../workspace-permissions');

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

  const checked = (args) => isBlocked(args?.cmd, blockedPatterns) ? null : safeCommand(args?.cmd, args?.cwd, opts.scope);

  const runCmd = (args, context) =>
    new Promise((resolve) => {
      const signal = opts.signal || context?.signal;
      signal?.throwIfAborted();
      const cmd = String((args && args.cmd) || '').trim();
      const safe = context?.safeOnly ? checked(args) : null;
      if (context?.safeOnly && (!safe || safe.key !== context.safeOnly)) throw new Error('Команда или её область изменилась после подтверждения');
      if (safe?.sequence) {
        resolve((async () => {
          const output = { stdout: '', stderr: '', exit: 0 };
          for (const part of safe.sequence) {
            signal?.throwIfAborted();
            if (part.when === 'success' && output.exit !== 0) continue;
            const result = await runCmd({ cmd: part.cmd, cwd: safe.cwd }, { signal, safeOnly: part.safe.key });
            output.stdout = trimOutput(output.stdout + result.stdout);
            output.stderr = trimOutput(output.stderr + result.stderr);
            output.exit = result.exit;
          }
          return output;
        })());
        return;
      }
      if (safe?.probe) {
        const { type, program } = safe.probe;
        if (type === 'which') {
          const paths = which(program);
          resolve({ stdout: paths.length ? paths.join('\n') + '\n' : '', stderr: '', exit: paths.length ? 0 : 1 });
        } else {
          resolve(runVersion(program, signal).then((result) => ({ stdout: result.version ? result.version + '\n' : '',
            stderr: '', exit: result.available ? 0 : 1 })));
        }
        return;
      }
      if (/^lokalai-(?:test|project)(?:\s|$)/i.test(cmd) && !safe?.isolatedTest) throw new Error('Изолированный тест требует предодобренной команды и локального Docker');
      if (safe?.isolatedTest) {
        const { image, file, runner, recipe, files } = safe.isolatedTest;
        const source = recipe ? snapshot(files, opts.scope, recipe) : readCheckedFile(opts.scope.check, file, 1024 * 1024);
        resolve(runIsolatedTest(safe.executable, image, source, { timeout: recipe?.startsWith('android-') ? 300000 : timeoutMs, signal, runner, recipe })
          .then((result) => ({ ...result, stdout: trimOutput(recipe?.startsWith('android-') ? result.stdout.replace(/^LOKALAI_ANDROID_APK:.*$/gm, '') : result.stdout), stderr: trimOutput(result.stderr) })));
        return;
      }
      const cwd = safe?.cwd || (opts.check ? opts.check(args?.cwd || '.', 'terminal') : args && args.cwd ? path.resolve(args.cwd) : path.resolve(sandboxRoot));
      if (opts.check && !safe) opts.check(cwd, 'git');
      opts.protect?.(cwd, 'terminal');
      const t0 = Date.now();
      if (safe?.findstr) {
        const result = runLiteralSearch(safe.findstr, opts.scope, maxOutputChars, signal);
        resolve({ ...result, stdout: trimOutput(result.stdout), stderr: '', ms: Date.now() - t0 });
        return;
      }
      const environment = safe?.git ? {
        ...Object.fromEntries(Object.entries(process.env).filter(([name]) => ['SYSTEMROOT', 'WINDIR'].includes(name.toUpperCase()))),
        GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      } : safe?.syntaxFile ? Object.fromEntries(Object.entries(process.env)
        .filter(([name]) => ['SYSTEMROOT', 'WINDIR'].includes(name.toUpperCase()))) : undefined;
      const source = safe?.syntaxFile ? readCheckedFile(opts.scope.check, safe.syntaxFile, 1024 * 1024) : null;
      const options = {
        cwd,
        ...(safe ? { env: environment } : { shell }),
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      };
      const finished = (error, stdout, stderr) => {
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
      };
      if (safe) {
        const child = execFile(safe.executable, safe.argv, options, finished);
        if (source) {
          child.stdin.on('error', () => { /* The process exit reports failed startup or syntax validation. */ });
          child.stdin.end(source);
        }
      }
      else exec(cmd, options, finished);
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
      safeCommand: checked,
      run(args, context) {
        const blocked = isBlocked(args.cmd, blockedPatterns);
        if (blocked) throw new Error('команда заблокирована паттерном: ' + blocked);
        return runCmd(args, context);
      },
    },
  ];
}

module.exports = { createTerminalTools, isBlocked };