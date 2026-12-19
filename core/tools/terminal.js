'use strict';
// Терминал: одноразовые команды через child_process (ARCHITECTURE.md §8).
// Интерактивные сессии (node-pty) — позже; здесь только run(cmd) → {stdout,stderr,exit}.
const path = require('path');
const { processJobs } = require('../process-jobs');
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
  const timeoutMs = opts.timeoutMs || 3600000;
  const maxOutputChars = opts.maxOutputChars || 20000;
  const blockedPatterns = opts.blockedPatterns || [];
  const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/bash';

  function trimOutput(s) {
    const str = String(s == null ? '' : s);
    if (str.length <= maxOutputChars) return str;
    return str.slice(0, maxOutputChars) + '\n…(обрезано, всего ' + str.length + ' символов)';
  }

  const dev = require('./dev-requests');
  const inspectDev = (args, name) => dev.request(name, args, opts.scope, text => isBlocked(text, blockedPatterns));
  const checked = (args, name = 'terminal.run') => {
    if (isBlocked(args?.cmd, blockedPatterns)) return null;
    if (opts.scope?.terminalPolicy?.() !== 'autonomous') return name === 'terminal.run' ? safeCommand(args?.cmd, args?.cwd, opts.scope) : null;
    // Preserve only explicitly separate project operations. Container diagnostics
    // must never probe the host, including when the image is unavailable.
    if (name === 'terminal.run' && typeof args?.cmd === 'string' && Object.keys(args).every(k => ['cmd','cwd'].includes(k)) && /^\s*(?:git(?:\.exe)?|findstr(?:\.exe)?|lokalai-(?:test|project))\s/i.test(args?.cmd)) {
      const safe = safeCommand(args.cmd, args.cwd, opts.scope);
      if (safe?.git || safe?.findstr || safe?.isolatedTest) return safe;
    }
    const request = inspectDev(args, name);
    return request.ok ? { ...request.plan, command: request.command } : null;
  };

  const runCmd = (args, context, name = 'terminal.run') =>
    new Promise((resolve) => {
      const signal = opts.signal || context?.signal;
      signal?.throwIfAborted();
      const cmd = String((args && args.cmd) || '').trim();
      const safe = context?.safeOnly ? checked(args, name) : null;
      if (context?.safeOnly && (!safe || safe.key !== context.safeOnly)) throw new Error('Команда или её область изменилась после подтверждения');
      if (safe?.dev) {
        resolve(processJobs().capture({ ...context, signal, workspaceId: opts.scope.id }, (onOutput, execution) =>
          require('./dev-sandbox').execute(opts.scope, safe.command, safe.cwd, execution, [], false, onOutput)));
        return;
      }
      if (!safe && (name !== 'terminal.run' || args?.executable !== undefined)) throw new Error('Для структурированного запуска требуется согласованная изоляция Docker');
      if (!safe && ['autonomous','approved-only'].includes(opts.scope?.terminalPolicy?.())) throw new Error('Выполнение на хосте запрещено политикой проекта');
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
      const key = JSON.stringify([process.platform === 'win32' ? cwd.toLowerCase() : cwd, cmd]);
      resolve(processJobs().run(safe ? safe.executable : shell,
        safe ? safe.argv : [process.platform === 'win32' ? '/d' : '-c', ...(process.platform === 'win32' ? ['/s', '/c'] : []), process.platform === 'win32' ? '"' + cmd + '"' : cmd],
        { cwd, convId: context?.convId, workspaceId: opts.scope?.id, env: environment, windowsVerbatimArguments: !safe && process.platform === 'win32', signal, key, input: source, timeout: timeoutMs, preview: maxOutputChars, onProgress: context?.onProcess }));
    });

  const docker = !!opts.scope?.devImage?.();
  function dockerTool(name) {
    return { name, description: (name === 'terminal.run' ? require('./dev-sandbox').description(opts.scope) : dev.descriptions[name]) +
        ' Пример ' + JSON.stringify(dev.examples[name]),
      parent: name === 'terminal.run' ? undefined : 'terminal.run',
      availability: () => name === 'terminal.http' && !opts.scope.devOnline() ? 'network-policy' : null,
      inputSchema: dev.schemas[name], example: dev.examples[name],
      safeCommand: args => checked(args, name),
      commandError: args => inspectDev(args, name),
      run: (args, context) => runCmd(args, context, name),
    };
  }
  return [
    docker ? dockerTool('terminal.run') : {
      name: 'terminal.run',
      commandError: args => inspectDev(args, 'terminal.run'),
      description: 'Хост. Единственная строка cmd и необязательный cwd относительно рабочей папки. Применяется политика команд проекта. Без интерактивного ввода.',
      example: { cmd: 'node --version', cwd: '.' },
      inputSchema: {
        type: 'object', additionalProperties:false,
        properties: {
          cmd: { type: 'string', description: 'Команда' },
          cwd: { type: 'string', description: 'Каталог выполнения (по умолчанию песочница)' },
        },
        required: ['cmd'],
      },
      safeCommand: args => checked(args),
      run(args, context) {
        const blocked = isBlocked(args.cmd, blockedPatterns);
        if (blocked) throw new Error('команда заблокирована паттерном: ' + blocked);
        return runCmd(args, context);
      },
    },
    {
      name: 'terminal.output',
      description: 'Прочитать страницу stdout или stderr команды текущего диалога по jobId. Для следующей страницы передай next как offset.',
      inputSchema: { type: 'object', required: ['jobId', 'stream'], properties: {
        jobId: { type: 'string' }, stream: { type: 'string', enum: ['stdout', 'stderr'] }, offset: { type: 'integer', minimum: 0 },
      } },
      run({ jobId, stream, offset = 0 }, context) {
        opts.scope?.check('.', 'read');
        const jobs = processJobs();
        const job = jobs.describe(jobId);
        if (!context?.convId || job?.convId !== context.convId || job.workspaceId !== opts.scope?.id) throw new Error('Журнал недоступен в этом диалоге');
        const page = jobs.output(jobId, stream, offset, 512);
        if (!page) throw new Error('Недопустимый поток или позиция');
        return { jobId, stream, next: page.next, eof: page.next === offset,
          output: Buffer.from(page.data, 'base64').toString('utf8') };
      },
    },
    ...(docker ? ['terminal.build','terminal.script','terminal.http'].map(dockerTool) : []),
  ];
}

module.exports = { createTerminalTools, isBlocked };