'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { scrub, errorsFile } = require('../core/error-log');
const config = require('../core/config');
const { createApprovalQueue } = require('./approval');

// read-only инструменты авто-одобряются (mode «allow»), если пользователь не
// выбрал для них другой режим вручную (data/workspace-tool-policy.json).
const READ_ONLY = new Set(['terminal.output', 'android.discover', 'android.project', 'system.which', 'system.environment', 'system.version', 'fs.read', 'fs.list', 'fs.search', 'project.list', 'web.search', 'web.read', 'weather', 'browser.read', 'browser.scroll', 'browser.tabs.list', 'browser.tabs.info', 'data.read', 'document.read', 'document.ocr']);
const DEFAULT_ALLOW = new Set([...READ_ONLY, 'data.save', 'browser.persist', 'browser.tabs.create', 'browser.tabs.switch', 'browser.tabs.close', 'delegate.list', 'delegate.list_tasks', 'delegate.status', 'delegate.result',
  'delegate.cancel', 'delegate.ask', 'delegate.review', 'delegate.submit']);
const AUTOMATION_KEY = '$automatic';
const PRIVATE = /(?:token|secret|password|passwd|authorization|cookie|credential|api.?key|private.?key)/i;
const MAX_IMAGE = 1024 * 1024;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function redactText(value) {
  const text = String(value ?? '');
  const key = config.getConfig().engine?.apiKey;
  const known = key && key.length >= 4 ? text.split(key).join('***') : text;
  return scrub(known.replace(/(\b[\w.-]*(?:token|secret|password|passwd|authorization|cookie|credential|api[_.-]?key|private[_.-]?key)[\w.-]*["']?\s*(?:[:=]\s*|\s+))(["'])(.*?)\2/gi, '$1$2***$2'))
    .replace(/(\b[\w.-]*(?:token|secret|password|passwd|authorization|cookie|credential|api[_.-]?key|private[_.-]?key)[\w.-]*["']?)((?:\s*[:=]\s*|\s+)["']?)([^"'\s,;}&]+)/gi, '$1$2***')
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w_]{12,}|xox[baprs]-[\w-]{12,}|AKIA[A-Z0-9]{16})\b/g, '***')
    .replace(/(https?:\/\/)[^/\s@]*:[^/\s@]*@/gi, '$1***@')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '');
}

function redactValue(value, limit = 12000) {
  let clipped = false;
  let remaining = limit;
  function visit(item, depth) {
    if (remaining <= 0) {
      clipped = true;
      return '…';
    }
    remaining -= 4;
    if (typeof item === 'string') {
      const cleaned = redactText(item.slice(0, Math.max(0, remaining) + 256));
      if (item.length > remaining || cleaned.length > remaining) clipped = true;
      const text = cleaned.slice(0, Math.max(0, remaining));
      remaining -= text.length;
      return text;
    }
    if (!item || typeof item !== 'object') return item;
    if (depth >= 8) {
      clipped = true;
      return '…';
    }
    const keys = Object.keys(item);
    if (keys.length > 60) clipped = true;
    if (Array.isArray(item)) return item.slice(0, 60).map((v) => visit(v, depth + 1));
    return Object.fromEntries(keys.slice(0, 60).map((key) => [
      redactText(key).slice(0, 200),
      PRIVATE.test(key) ? '***' : visit(item[key], depth + 1),
    ]));
  }
  return { data: visit(value, 0), clipped };
}

function inspect(value, limit = 12000) {
  const inspected = redactValue(value, limit);
  const data = inspected.data;
  let clipped = inspected.clipped;
  const text = typeof data === 'string' ? data : (JSON.stringify(data, null, 2) ?? '');
  clipped ||= text.length > limit;
  return { text: text.slice(0, limit) + (clipped ? '\n… (сокращено)' : ''), clipped };
}

function asNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function modelMetrics(result, reserve) {
  const usage = result.usage || {};
  const timings = result.raw?.timings || result.serverTimings || {};
  const prompt = asNumber(usage.prompt_tokens);
  const completion = asNumber(usage.completion_tokens);
  const processed = asNumber(timings.prompt_n);
  const reused = asNumber(timings.cache_n);
  const generated = asNumber(timings.predicted_n);
  return {
    prompt: prompt ?? (processed !== null && reused !== null ? processed + reused : null),
    completion,
    total: asNumber(usage.total_tokens) ?? (prompt !== null && completion !== null ? prompt + completion : null),
    cached: asNumber(usage.prompt_tokens_details?.cached_tokens) ?? asNumber(timings.cache_n),
    context: asNumber(timings.n_ctx),
    occupied: processed !== null && reused !== null && generated !== null ? processed + reused + generated : null,
    requestTokens: prompt !== null && (completion ?? generated) !== null ? prompt + (completion ?? generated) : null,
    promptRate: asNumber(timings.prompt_per_second),
    generationRate: asNumber(timings.predicted_per_second),
    generated,
    generationMs: asNumber(timings.predicted_ms),
    reserve: asNumber(reserve),
    ttft: asNumber(result.timing?.ttft),
    ms: asNumber(result.timing?.ms),
  };
}

function attachmentPreviews(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 2).flatMap((item) => {
    const match = typeof item?.src === 'string' && item.src.length <= MAX_IMAGE * 1.4 &&
      /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(item.src);
    if (!match) return [];
    const bytes = Buffer.from(match[2], 'base64');
    const valid = match[1] === 'png' ? bytes.subarray(0, 8).equals(PNG) :
      bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    return valid && bytes.length <= MAX_IMAGE ? [{ name: String(item.name || 'Изображение').slice(0, 200), src: item.src }] : [];
  });
}

function createWorkspace({ emit, getRegistry, getExtraTools = () => [], getWindow, getContext = () => null, redactSecrets = (text) => text, dialog, shell,
  policyPath = path.join(config.ROOT, 'data', 'workspace-tool-policy.json') }) {
  const confirm = createApprovalQueue(getWindow, dialog);
  const { blocker } = require('../core/task-blockers');
  let policy;
  let writes = Promise.resolve();
  async function readPolicy() {
    if (!policy) policy = fs.readFile(policyPath, 'utf8').then(JSON.parse).catch(() => ({}));
    return (await policy) || {};
  }
  function individualMode(saved, name) {
    if (/^terminal\.(build|script|http)$/.test(name) && saved['terminal.run'] === 'deny') return 'deny';
    const selected = saved[name];
    if (selected === 'deny' || selected === 'confirm' || selected === 'allow') return selected;
    return DEFAULT_ALLOW.has(name) ? 'allow' : 'confirm';
  }
  async function mode(name, { tool, scope, unattended, autonomousProject, scopedSandbox } = {}) {
    const saved = await readPolicy();
    const selected = individualMode(saved, name);
    if (unattended) {
      if (!saved[name] && (scope?.id || scopedSandbox) && ['fs.write', 'fs.edit', 'data.merge', 'data.export'].includes(name)) return 'allow';
      if (!saved[name] && autonomousProject && tool?.projectResearch === true && ['browser.goto', 'browser.persist', 'browser.tabs.create', 'browser.tabs.switch', 'browser.tabs.close'].includes(name)) return 'allow';
      if (!saved[name] && autonomousProject && scope?.permissions().includes('create') && name === 'document.create') return 'allow';
      return selected;
    }
    return selected === 'confirm' && saved[AUTOMATION_KEY] === true ? 'allow' : selected;
  }
  function setPolicy(name, selected) {
    if (typeof name !== 'string' || name === AUTOMATION_KEY ||
        (!getRegistry()?.get(name) && !getExtraTools().some((tool) => tool.name === name)) ||
        !['deny', 'confirm', 'allow'].includes(selected)) return { ok: false, error: 'Недопустимое разрешение' };
    return savePolicy(name, selected);
  }
  function savePolicy(name, selected) {
    const save = writes.then(async () => {
      const draft = { ...await readPolicy(), [name]: selected };
      await fs.mkdir(path.dirname(policyPath), { recursive: true });
      await fs.writeFile(policyPath + '.tmp', JSON.stringify(draft, null, 2), { mode: 0o600 });
      await fs.rename(policyPath + '.tmp', policyPath);
      policy = Promise.resolve(draft);
      return { ok: true };
    });
    writes = save.catch(() => {});
    return save.catch(() => ({ ok: false, error: 'Не удалось сохранить разрешение' }));
  }

  async function previewScreenshot(file, android = false) {
    if (typeof file !== 'string') return null;
    try {
      const root = await fs.realpath(config.resolvePath(android ? 'data/android' : config.getConfig().paths?.browserProfile || 'data/browser'));
      const target = await fs.realpath(file);
      if (android ? path.dirname(path.dirname(target)) !== root || !/^[a-f0-9-]{36}\.png$/.test(path.basename(target)) :
        path.dirname(target) !== root || !/^shot-\d+\.png$/.test(path.basename(target))) return null;
      const handle = await fs.open(target, 'r');
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > MAX_IMAGE) return null;
        const buffer = Buffer.alloc(stat.size);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length);
        if (bytesRead !== buffer.length || !buffer.subarray(0, 8).equals(PNG)) return null;
        return 'data:image/png;base64,' + buffer.toString('base64');
      } finally {
        await handle.close();
      }
    } catch {
      return null;
    }
  }

  function turn(convId, observe) {
    const journal = [];
    const stats = [];
    const started = Date.now();
    let calls = 0;
    let totalModelCalls = 0;
    let limit = null;
    let seq = 0;
    let previews = 0;
    let lastLive = 0;
    function event(kind, payload) {
      observe?.(kind, payload);
      const entry = { kind, ...payload, seq: ++seq, at: Date.now() };
      journal.push(entry);
      if (journal.length > 240) journal.shift();
      emit('workspace:event', { convId, entry });
      return entry;
    }
    function legacyStep(step, readOnlyTelemetry = false) {
      if (readOnlyTelemetry && step.kind === 'tool') {
        event('tool', {
          name: step.name, state: step.ok ? 'done' : 'error', step: calls, limit, ms: step.ms,
          args: inspect(step.args).text, result: inspect(step.result ?? step.error).text,
        });
      }
      if (step.kind === 'limit-raised') limit = step.to;
      if (step.kind === 'strategy-recovery') event(step.kind, { step: step.step, name: step.origin });
      if (step.kind === 'retry') event('retry', { step: step.step, attempt: step.attempt, channel: step.channel, error: step.error });
      if (step.kind === 'compression') event('compression', { before: step.before, after: step.after });
      if (step.kind === 'limit-raised') event('limit', { from: step.from, limit });
    }
    async function modelCall(invoke, opts, { summary = false, agent = false } = {}) {
      if (!summary) calls++;
      totalModelCalls++;
      const id = seq + 1;
      const t0 = performance.now();
      const reserve = asNumber(opts.reserveTokens ?? opts.maxTokens);
      const capacity = getContext();
      function withContext(result) {
        const metrics = modelMetrics(result, reserve);
        return { ...metrics, ...(result.generationBudget && {budgetCaps:result.generationBudget.caps}), context: metrics.context ?? capacity, outputLimit: asNumber(result.allocatedOutput ?? result.toolDiagnostic?.maxTokens ?? opts.maxTokens),
          ...(opts.budgetRetry && {budgetRetry:opts.budgetRetry}),
          ...(result.toolDiagnostic?.finish === 'length' && {cut:'length'}) };
      }
      event('model', { id, state: 'running', summary, step: calls, limit, metrics: { reserve } });
      try {
        const result = await invoke({
          ...opts,
          onWorkspaceMetrics(metrics) {
            const now = performance.now();
            if (now - lastLive < 300) return;
            lastLive = now;
            emit('workspace:metrics', { convId, id, metrics: withContext(metrics) });
          },
        });
        const metrics = withContext(result);
        stats.push(metrics);
        const intermediate = agent && result.toolCalls?.length ? inspect(result.content, 3000).text : undefined;
        event('model', { id, state: result.aborted || result.finishReason === 'repetition' ? 'stopped' : 'done', summary, step: calls, limit, metrics, intermediate });
        return result;
      } catch (error) {
        event('model', { id, state: 'error', summary, step: calls, limit, error: inspect(error.message, 2500).text, metrics: { ms: performance.now() - t0, reserve } });
        throw error;
      }
    }
    function tools(registry, signal, scope, hasProjects = false, autonomousProject = false, unattended = false, scopedSandbox = false) {
      return {
        openai: () => registry.openai(),
        // Метаданные инструмента для агента (ARCHITECTURE.md §8): parallel —
        // read-only инструменты можно исполнять параллельными партиями.
        meta(name) {
          const tool = registry.get(name);
          if (!tool) return null;
          return { name, description: redactText(tool.description).slice(0, 1200), parallel: tool.parallel === true };
        },
        async call(name, args) {
          const tool = registry.get(name);
          if (tool) {
            const issue = require('../core/tools/contracts').argumentIssue(tool, args);
            if (issue) {
              event('tool', { name, state:'denied', code:issue.code, result:issue.error, step:calls, limit });
              return issue;
            }
          }
          const description = redactText(tool?.description).slice(0, 1200);
          const delegation = name.startsWith('delegate.');
          const argsPreview = inspect(delegation ? { provider: args?.provider, worker: args?.worker, task_id: args?.task_id } : args);
          const id = seq + 1;
          const provider = name.startsWith('delegate.') && typeof args?.provider === 'string' ? redactText(args.provider) : undefined;
          event('tool', { id, state: 'running', name, provider, description, args: redactSecrets(argsPreview.text), step: calls, limit });
          const start = performance.now();
          let selected = await mode(name, { tool, scope, unattended, autonomousProject, scopedSandbox });
          const restricted = (config.isManagedInstall() || hasProjects || !!scope?.id) && /^(?:terminal\.(?:run|build|script|http)|project\.(?:run|test)|git\.)/.test(name);
          const terminalPolicy = scope?.terminalPolicy?.();
          const approvedOnly = restricted && ['approved-only','autonomous'].includes(terminalPolicy);
          const safe = !signal.aborted && selected !== 'deny' && restricted && scope?.id ? tool?.safeCommand?.(args) : null;
          if (selected !== 'deny') {
            if (name === 'fs.edit' && scope?.id && scope.permissions().includes('edit') &&
                !(await readPolicy())[name]) selected = 'allow';
            if (restricted) selected = safe && (scope.commandAllowed(safe.key, safe.exact || terminalPolicy === 'approved-only') ||
                (safe.diagnostic && terminalPolicy !== 'approved-only' && scope.diagnosticsAllowed?.() !== false) ||
                (terminalPolicy === 'autonomous' && (safe.dev || safe.git || safe.findstr))) ? 'allow' : 'confirm';
            if (scope?.diagnosticsAllowed?.() === false && (name.startsWith('system.') || safe?.diagnostic)) selected = 'deny';
            if (scope?.id && ['fs.delete', 'fs.move'].includes(name)) selected = 'confirm';
          }
          if (tool?.selfApproval && selected !== 'deny') selected = unattended ? 'confirm' : 'allow';
          const fail = (details) => {
            event('tool', { id, name, state: 'denied', step: calls, limit, result: details.reason });
            return { ok: false, code: details.code, error: details.reason, blocker: details };
          };
          if (tool?.projectPolicy && selected !== 'deny') {
            if (!tool.projectPolicy(args)) {
              return fail(tool.projectBlocker?.(args) || blocker('approval', 'Действие Android не разрешено политикой проекта',
                { tool: name, permission: name, alternatives: ['android.readiness'] }));
            }
            selected = tool.manualOnly ? 'confirm' : 'allow';
          }
          // Only a parsed, revalidated operation may ask in an interactive project.
          const askSafe = autonomousProject && tool?.restrictedToSafe && safe && !approvedOnly && scope?.terminalPolicy?.() === 'confirm';
          if (!signal.aborted && selected !== 'deny' && terminalPolicy === 'autonomous' && tool?.commandError && !safe) {
            const issue = tool.commandError(args);
            event('tool', { id, name, state: 'denied', step: calls, limit, result: issue.error });
            return issue;
          }
          if (!signal.aborted && unattended && selected === 'confirm' && !askSafe) {
            const alternatives = restricted ? ['system.which', 'system.version', 'system.environment', 'fs.edit', 'lokalai-project'] : [];
            const details = blocker('approval', 'Действие требует предварительно согласованных прав проекта',
              { tool: name, permission: restricted ? 'terminal' : name, alternatives });
            return { ...fail(details), ...(restricted ? { alternatives } : {}) };
          }
          if (!signal.aborted && selected !== 'deny' && ((tool?.restrictedToSafe && !safe) ||
              (approvedOnly && selected === 'confirm'))) {
            const error = 'Команда недоступна без подтверждения. Для диагностики используйте system.which/system.version, для правок fs.edit, для чтения fs.read/fs.search. Пропущенную проверку укажите в результате.';
            return fail(blocker('terminal', error, { tool: name, permission: 'terminal', alternatives: ['system.which', 'fs.edit'] }));
          }
          let response;
          let state;
          let denial;
          let denialCode;
          let manualApproved = false;
          if (signal.aborted) state = 'stopped';
          else if (selected === 'deny') {
            state = 'denied';
            denial = 'Инструмент запрещён политикой';
          }
          else if (selected === 'confirm' && tool) {
            event('tool', { id, state: 'approval', name, step: calls, limit });
            const exact = inspect(args, 24000);
            if (exact.clipped) {
              state = 'denied';
              denialCode = 'APPROVAL_ARGUMENTS';
              denial = 'Аргументы слишком велики для безопасного подтверждения';
            } else {
              const answer = await confirm({
                type: 'warning',
                title: 'Подтверждение действия',
                message: name,
                detail: (tool.approvalDetail?.(args) || '') + (safe ? 'Проверенная команда в папке ' + safe.cwd + '\n\n' : restricted
                  ? 'Команда получает права процесса LokalAI и может читать, изменять и передавать данные за пределами проекта. Проверьте команду и её скрипты.\n\n' : '') +
                  description + '\n\n' + exact.text,
                buttons: safe ? ['Отклонить', 'Разрешить один раз', 'На текущую сессию', 'Всегда для проекта'] :
                  ['Отклонить', 'Выполнить один раз'],
                defaultId: 0, cancelId: 0, noLink: true,
              }, signal);
              const choice = [null, 'once', 'session', 'always'][answer.response];
              if (!choice || (!safe && choice !== 'once')) {
                state = 'denied';
                denialCode = answer.code || 'APPROVAL_DENIED';
                denial = answer.code === 'APPROVAL_UNAVAILABLE' ? 'Окно подтверждения недоступно' : 'Пользователь не подтвердил действие';
              } else if (!signal.aborted) {
                manualApproved = true;
                if (safe) scope.rememberCommand(safe.key, choice);
              }
            }
          }
          if (signal.aborted) state = 'stopped';
          if (!state) {
            const call = () => {
              if (signal.aborted) return { ok: false, code: 'ABORTED', error: 'Действие остановлено' };
              observe?.('tool', { id, name, state: 'executing' });
              return registry.call(name, args, { signal, scope, convId, manualApproved, onProcess: (process) => {
                if (process.status === 'starting' || process.status === 'done' || process.status === 'failed') {
                  observe?.('process', { id: process.id, state: process.status, name, exit: process.exit, reason: process.reason });
                }
                emit('process:changed', { convId, name, ...process,
                  stdout: redactSecrets(process.stdout ?? ''), stderr: redactSecrets(process.stderr ?? '') });
              }, ...(safe ? { safeOnly: safe.key } : {}) });
            };
            response = scope ? await scope.run(call, async (request) => {
              if (unattended) return { code: 'APPROVAL_REQUIRED', error: 'Действие требует предварительно согласованных прав проекта' };
              if (approvedOnly) return { code: 'TERMINAL_SCOPE', error: 'Права проекта для команды изменились' };
              event('tool', { id, state: 'approval', name, step: calls, limit });
              const answer = await confirm({
                type: 'warning', title: 'Доступ к рабочей директории',
                message: request.operation + ' · ' + request.path,
                detail: 'Доступ на сессию или постоянно применяется ко всей папке ' + scope.root,
                buttons: ['Отклонить', 'Один раз', 'На сессию', 'Постоянно'], defaultId: 0, cancelId: 0, noLink: true,
              }, signal);
              if (answer.code) return { code: answer.code, error: 'Окно подтверждения доступа недоступно' };
              return [null, 'once', 'session', 'always'][answer.response] ||
                { code: 'APPROVAL_DENIED', error: 'Пользователь не подтвердил доступ к рабочей директории' };
            }) : await call();
            state = signal.aborted ? 'stopped' :
              response.ok && !(typeof response.result?.exit === 'number' && response.result.exit !== 0) ? 'done' : 'error';
          } else {
            response = { ok: false, error: state === 'stopped' ? 'Действие остановлено' : denial || 'Действие отклонено',
              code: state === 'stopped' ? 'ABORTED' : denialCode || 'TOOL_DENIED' };
          }
          if (response.ok && tool?.commandError && (response.result?.timeout || response.result?.exit !== 0)) {
            response.code = response.result.timeout ? 'COMMAND_TIMEOUT' : 'COMMAND_FAILED';
            response.error = response.result.timeout ? 'Истёк timeout. Проверьте журнал перед повтором.' :
              'Программа завершилась с кодом ' + response.result.exit + '. Проверьте stderr и terminal.output по jobId.';
          }
          const ms = performance.now() - start;
          let image = null;
          if (response.ok && ['browser.screenshot', 'android.screenshot'].includes(name) && !args?.path && previews < 4) {
            image = await previewScreenshot(response.result?.path, name === 'android.screenshot');
            if (image) previews++;
          }
          event('tool', { id, state, name, provider: provider || response.result?.provider, step: calls, limit, ms, result: redactSecrets(inspect(response.ok ? response.result : response.error).text), image });
          if (response.code === 'ACCESS_DENIED' && !response.workspaceCode && scope?.id &&
              ['fs.list','fs.read','fs.search'].includes(name) && scope.diagnosticsAllowed?.() !== false &&
              registry.get('system.environment') && await mode('system.environment') !== 'deny') {
            const error = 'Путь вне разрешённой области. Для диагностики JDK и SDK вызови system.environment. Не повторяй запрос этого пути.';
            const alternatives = ['system.environment'];
            return { ok: false, code: 'PROJECT_SCOPE', error, alternatives,
              blocker: { ...blocker('approval', error, { tool: name, permission: response.operation, alternatives }), code: 'PROJECT_SCOPE' } };
          }
          return response;
        },
      };
    }
    function snapshot() {
      const observed = stats.filter((m) => m.total != null);
      return {
        journal,
        ms: Date.now() - started,
        total: observed.length ? observed.reduce((total, m) => total + m.total, 0) : null,
        partialUsage: observed.length !== totalModelCalls,
      };
    }
    return { event, legacyStep, modelCall, tools, snapshot, setLimit: (value) => { limit = value; } };
  }

  function register(ipcMain) {
    const handle = (name, callback) => ipcMain.handle('workspace:' + name, (evt, payload) => {
      const owner = getWindow();
      if (!owner || evt.sender !== owner.webContents || evt.senderFrame !== owner.webContents.mainFrame) {
        return { ok: false, error: 'Недоступно' };
      }
      return callback(payload);
    });
    handle('tools', async () => {
      const saved = await readPolicy();
      const tools = getRegistry()?.list() || [];
      tools.push(...getExtraTools());
      return tools.map((item) => ({
        name: item.name, description: redactText(item.description), mode: individualMode(saved, item.name),
        parallel: item.parallel === true,
      }));
    });
    handle('automation', async (payload) => {
      if (typeof payload === 'undefined') return { ok: true, enabled: (await readPolicy())[AUTOMATION_KEY] === true };
      if (typeof payload?.enabled !== 'boolean') return { ok: false, error: 'Некорректный режим' };
      const result = await savePolicy(AUTOMATION_KEY, payload.enabled);
      return result.ok ? { ok: true, enabled: payload.enabled } : result;
    });
    handle('policy', (p) => setPolicy(p?.name, p?.mode));
    handle('projects', async () => {
      const list = await getRegistry()?.call('project.list', {});
      return list?.ok ? list.result.projects : [];
    });
    handle('logs', async () => {
      let file;
      try {
        file = await fs.open(errorsFile(), 'r');
        const { size } = await file.stat();
        const bytes = Buffer.alloc(Math.min(size, 65536));
        await file.read(bytes, 0, bytes.length, size - bytes.length);
        return [...bytes.toString('utf8').matchAll(/^== (\d{4}-\d\d-\d\dT[\d:.]+Z) \[(agent|agent-llm|agent-continue|chat-turn|chat|engine|monitor|telegram)\]/gm)]
          .slice(-100).reverse().map((m) => ({ at: m[1], source: m[2] }));
      } catch {
        return [];
      } finally {
        await file?.close();
      }
    });
    handle('link', async (value) => {
      if (typeof value !== 'string' || value.length > 4096) return;
      let url;
      try { url = new URL(value); } catch { return; }
      if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) {
        await shell.openExternal(url.href);
      }
    });
  }

  return { register, turn, confirm, mode };
}

function cpuCounters() {
  return os.cpus().reduce((sum, { times }) => ({
    idle: sum.idle + times.idle,
    total: sum.total + Object.values(times).reduce((a, b) => a + b, 0),
  }), { idle: 0, total: 0 });
}

function createHostSampler() {
  let previous = cpuCounters();
  let windows = null;
  let lastWindows = 0;
  let busy = false;
  return () => {
    const current = cpuCounters();
    const total = current.total - previous.total;
    const cpu = total > 0 ? Math.max(0, Math.min(100, (1 - (current.idle - previous.idle) / total) * 100)) : null;
    previous = current;
    if (process.platform === 'win32' && !busy && Date.now() - lastWindows >= 15000) {
      busy = true;
      lastWindows = Date.now();
      const script = '$m=Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory -ErrorAction Stop; "$($m.CommittedBytes),$($m.CommitLimit)"';
      execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
        { timeout: 7000, windowsHide: true, maxBuffer: 4096 }, (error, stdout) => {
          busy = false;
          const m = !error && /^(\d+),(\d+)$/.exec(stdout.trim());
          windows = m && Number(m[2]) > 0 ? { used: Number(m[1]), total: Number(m[2]) } : null;
        });
    }
    return { cpu, ram: { used: os.totalmem() - os.freemem(), total: os.totalmem() }, windows };
  };
}

// /v1/models can report training context. /props reports the server slot configuration.
function safeHistory(messages) {
  return messages.map((message) => {
    const steps = message.meta?.agent?.steps;
    if (message.meta?.workspace || !Array.isArray(steps)) return message;
    return { ...message, meta: { ...message.meta, agent: { ...message.meta.agent, steps: steps.map((step) => ({
      ...step,
      summary: step.summary ? inspect(step.summary, 400).text : undefined,
      error: step.error ? inspect(step.error, 2500).text : undefined,
    })) } } };
  });
}

function createContextProbe(onCapabilities = () => {}) {
  let key;
  let context = null;
  let next = 0;
  return (engine) => {
    const identity = engine.running && engine.modelLoaded ? JSON.stringify([engine.host, engine.port, engine.pid, engine.model]) : null;
    if (identity !== key) {
      key = identity;
      context = null;
      onCapabilities(false);
      next = 0;
    }
    if (!identity || Date.now() < next) return context;
    next = Date.now() + 30000;
    const http = require('../core/engine-http');
    const current = require('../core/engine').apiEngine();
    if (current.host !== engine.host || current.port !== engine.port) return context;
    http.get(current, '/props?model=' + encodeURIComponent(engine.model), 2500).then((result) => {
      if (key === identity) {
        const generation = result.data?.default_generation_settings;
        context = asNumber(generation?.n_ctx);
        const template = result.data?.chat_template_tool_use || result.data?.chat_template;
        const info = typeof template === 'string' && template ? {
          hash:require('node:crypto').createHash('sha256').update(template).digest('hex').slice(0,12),
          thinking:/\benable_thinking\b/.test(template), tools:/\btools\b/.test(template), calls:/\btool_calls\b/.test(template),
        } : undefined;
        // default_generation_settings.n_predict is the fallback when the
        // client omits max_tokens. Only explicit output caps constrain growth.
        const params = generation?.params;
        const limits = [result.data?.max_output_tokens,generation?.max_output_tokens,params?.max_output_tokens]
          .filter(n=>Number.isSafeInteger(n) && n>0);
        const supports = [generation,params].some(g=>g && Object.hasOwn(g,'reasoning_budget_tokens'));
        onCapabilities(supports,limits.length ? {...info,outputLimit:Math.min(...limits)} : info);
      }
    }).catch(() => {
      if (key === identity) { context = null; onCapabilities(false); }
    });
    return context;
  };
}

module.exports = { createWorkspace, createHostSampler, createContextProbe, attachmentPreviews, inspect, redactValue, safeHistory, modelMetrics };
