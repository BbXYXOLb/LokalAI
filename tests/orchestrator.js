'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { report } = require('../core/orchestrator-diagnostics');
const { createStore } = require('../core/db');
const { createOrchestrator, settings, shouldPlan, validatePlan, relative } = require('../core/orchestrator');
const config = require('../core/config');
const tempRoot = fs.realpathSync.native(os.tmpdir());
const { createProjectOrchestration, safePath } = require('../main/project-orchestration');

const step = (id, dependencies = [], overrides = {}) => ({
  id, title: 'Этап ' + id, goal: 'Выполни этап ' + id, priority: 3, model: 'local', dependencies,
  files: [id + '.txt'], artifacts: [id + '.txt'],
  criteria: [{ type: 'changed', path: id + '.txt' }], ...overrides,
});
const advice = (id) => step(id, [], { model: 'deepseek', files: [], artifacts: [], criteria: [{ type: 'advice' }] });

test('маршрутизация, проверка схемы плана, лимиты и зависимости', () => {
  const limits = settings({ mode: 'auto', maxTasks: 3 });
  assert.equal(shouldPlan('agent', 'Заверши разработку приложения'), true);
  assert.equal(shouldPlan('auto', 'Заверши разработку приложения для создания конспектов лекций'), true);
  assert.equal(shouldPlan('auto', 'Что такое OCR?'), false);
  assert.equal(shouldPlan('project', 'Привет'), false);
  assert.throws(() => settings({ maxTasks: 100 }), /параметр/);
  const validate = (tasks) => validatePlan({ tasks }, limits, ['deepseek']);
  assert.deepEqual(validate([step('first'), step('second', ['first'])]).tasks[1].dependencies, ['first']);
  assert.throws(() => validate([step('first', ['second']), step('second', ['first'])]), /Циклическая/);
  assert.throws(() => validate([step('first', ['other'])]), /Неизвестная/);
  assert.throws(() => validate([step('first'), step('first')]), /уникальны/);
  assert.throws(() => validate([step('first', [], { steps: 100 })]), /Бюджет/);
  assert.throws(() => validate([step('first', [], { artifacts: ['another.txt'] })]), /артефакта/);
  assert.throws(() => validate([step('first', [], { model: 'deepseek' })]), /Критерий/);
  for (const unsafe of ['../test', '.env', '/path', 'C:/path', 'path\\file', 'file:stream', 'folder/AUX', ' unsafe.txt']) assert.equal(relative(unsafe), false);
});

test('план LectureNotes нормализует Windows-пути и диагностирует именно поле критерия', () => {
  const root = String.raw`C:\Users\Григорий\projects\LectureNotes`;
  const limits = settings();
  const file = 'исходники/Экспорт PDF.js';
  const validate = (check) => validatePlan({ tasks: [step('t1', [], {
    files: [root + String.raw`\исходники\Экспорт PDF.js`],
    artifacts: [file],
    criteria: [check],
  })] }, limits, [], root);
  assert.deepEqual(validate({ type: 'changed', path: String.raw`.\исходники\экспорт pdf.js` }).tasks[0].files, [file]);
  assert.throws(() => validate({ type: 'changed', path: 'исходники/Другой.js' }), /tasks\[0\]\.criteria\[0\]\.path.*отсутствует в files/);
  assert.throws(() => validate({ type: 'test' }), /criteria\[0\]\.type.*команда тестирования/);
  assert.throws(() => validate({ type: 'exists', path: root + String.raw`\..\LectureNotes\исходники\Экспорт PDF.js` }), /обход пути/);
  assert.throws(() => validate({ type: 'exists', path: String.raw`C:\Users\Григорий\projects\LectureNotes-old\файл.js` }), /вне проекта/);
  assert.throws(() => validate({ type: 'exists', path: String.raw`C:файл.js` }), /обход пути/);
  assert.throws(() => validate({ type: 'exists', path: file + ':stream' }), /недопустимое имя/);
});

test('область проекта отклоняет ссылку на файл за пределами проекта', () => {
  const dir = fs.mkdtempSync(path.join(tempRoot, 'lokalai-orchestration-links-'));
  try {
    const root = path.join(dir, 'project');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(dir, 'outside.txt'), 'данные');
    fs.linkSync(path.join(dir, 'outside.txt'), path.join(root, 'linked.txt'));
    assert.throws(() => safePath(root, 'linked.txt'), /Ссылка запрещена/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('независимые внешние этапы идут параллельно; сбой блокирует только зависимых', async () => {
  const store = createStore(':memory:');
  const limits = settings({ project: 'demo', parallel: 2, attempts: 1 });
  const calls = [];
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  let simult = 0;
  let peak = 0;
  const stages = [advice('remote1'), advice('remote2'), step('local'), step('after', ['remote1'])];
  const orchestrator = createOrchestrator({
    store, plan: () => ({ tasks: stages }),
    baseline: () => ({}), verify: (_run, task) => ({ confirmed: task.id }), revalidate() {},
    async execute(_run, task, input) {
      calls.push(task.id);
      if (task.model === 'local') {
        assert.match(input.constraints, /локально/);
        release();
      } else {
        peak = Math.max(peak, ++simult);
        await waiting;
        simult--;
        if (task.id === 'remote1') throw new Error('Внешний провайдер недоступен');
      }
      return { tokens: 25 };
    },
  });
  const convId = store.createConversation();
  await orchestrator.start({ convId, goal: 'Проект', constraints: 'Только локально изменять файлы', config: limits, providers: ['deepseek'] });
  const result = await orchestrator.resume(convId);
  assert.equal(peak, 2);
  assert.deepEqual(calls, ['remote1', 'remote2', 'local']);
  assert.deepEqual(result.tasks.map(({ status }) => status), ['blocked', 'done', 'done', 'pending']);
  assert.equal(result.tasks[1].tokens, 25);
  store.close();
});

test('SQLite восстанавливает контрольные точки, этапы повторно не запускаются, отмена сохраняется', async () => {
  const dir = fs.mkdtempSync(path.join(tempRoot, 'lokalai-orchestration-store-'));
  const file = path.join(dir, 'database.sqlite');
  let store = createStore(file);
  const convId = store.createConversation();
  const calls = [];
  function open() {
    return createOrchestrator({
      store, plan: () => ({ tasks: [step('ocr'), step('asr', ['ocr']), step('export', ['asr'])] }),
      baseline: () => ({}), verify: (_run, task) => ({ checked: task.id }), revalidate() {},
      async execute(_run, task, input, signal) {
        calls.push(task.id);
        if (task.id === 'asr' && calls.filter((id) => id === 'asr').length === 1) {
          await delay(2000, undefined, { signal });
        }
        if (task.id === 'export') assert.deepEqual(input.dependencies, [{ id: 'asr', result: { checked: 'asr' }, artifacts: ['asr.txt'], contracts: [], criteria: [{ type: 'changed', path: 'asr.txt' }] }]);
        return {};
      },
    });
  }
  try {
    let service = open();
    const ctl = new AbortController();
    await service.start({ convId, goal: 'Конспекты лекций', config: settings({ project: 'demo' }), providers: [] });
    const running = service.resume(convId, ctl.signal);
    while (!calls.includes('asr')) await delay(5);
    service.modify(convId, 'asr', 'pause');
    const paused = await running;
    assert.equal(paused.tasks[1].status, 'paused');
    await service.resume(convId);
    assert.deepEqual(calls, ['ocr', 'asr']);
    // Simulate an interrupted persisted operation after a process exit.
    paused.status = 'running';
    paused.tasks[1].status = 'running';
    store.saveOrchestration(paused);
    store.close();
    store = createStore(file);
    service = open();
    assert.equal(service.get(convId).tasks[1].status, 'paused');
    const done = await service.resume(convId);
    assert.equal(done.status, 'done');
    assert.deepEqual(calls, ['ocr', 'asr', 'asr', 'export']);
    assert.equal(done.tasks[1].attempts, 2);
    service.modify(convId, null, 'cancel-project');
    assert.equal(service.get(convId).status, 'cancelled');
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('LectureNotes на макете: локальный резервный план, HTTP 500, length, проверка и изоляция этапов', async () => {
  const dir = fs.mkdtempSync(path.join(tempRoot, 'lokalai-lecture-mock-'));
  const project = 'lecture-fixture';
  const root = path.join(dir, project);
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'WORK_STATE.md'), 'Сохраняй исходный протокол отчётов.');
  const cfg = config.getConfig();
  const previous = cfg.paths.projectsDir;
  cfg.paths.projectsDir = dir;
  const store = createStore(':memory:');
  const convId = store.createConversation();
  const ids = ['inspect', 'ffmpeg', 'ocr', 'asr', 'llm', 'export', 'frontend', 'tests', 'docs'];
  const stages = ids.map((id, i) => step(id, i ? [ids[i - 1]] : [], id === 'tests'
    ? { criteria: [{ type: 'changed', path: 'tests.txt' }, { type: 'test' }] } : {}));
  let planAttempts = 0;
  let externalAttempts = 0;
  let terminalRuns = 0;
  const actual = new Map();
  const executed = [];
  const goal = 'Заверши разработку приложения для создания конспектов лекций';
  const constraints = 'Личные данные остаются локально.';
  const reports = [];
  const service = createProjectOrchestration({
    store, context: () => 16384, tools: (_, registry) => ({
      openai: () => registry.openai(),
      get: (name) => registry.get(name),
      call(name, args) {
        if (name === 'terminal.run' && ++terminalRuns === 1) return { ok: true, result: { exit: 1 } };
        return registry.call(name, args);
      },
    }),
    failure(error, stage, run) {
      const diagnostic = report(error, stage, { convId: run.convId, taskId: run.id });
      reports.push(diagnostic);
      return diagnostic;
    },
    providers: () => ({ role: 'coordinator', autoDelegate: true, maxProviderRequests: 1, providers: [{ id: 'deepseek' }] }),
    model: {
      async external() { externalAttempts++; throw new Error('HTTP 503'); },
      async local(messages, opts) {
        if (!opts.tools) {
          planAttempts++;
          if (planAttempts === 1) throw new Error('HTTP 500');
          assert.match(messages[0].content, /Сохраняй исходный протокол/);
          assert.match(messages[0].content, /Личные данные/);
          return { content: JSON.stringify({ tasks: stages, decisions: ['Принят единый формат отчётов.'] }) };
        }
        const original = JSON.parse(messages.find((m) => m.role === 'user').content);
        const id = original.task.id;
        assert.equal(original.goal, goal);
        assert.equal(original.constraints, constraints);
        assert.ok(!JSON.stringify(original).includes('черновик OCR'));
        assert.ok(opts.maxTokens <= 2048);
        const attempts = (actual.get(id) || 0) + 1;
        actual.set(id, attempts);
        if (id === 'ocr' && attempts === 1) return { finishReason: 'length', reasoning: 'черновик OCR' };
        if (id === 'ffmpeg' && attempts === 1) return { content: 'Проверка выполнена' }; // no artifact
        if (!messages.some(({ role }) => role === 'tool')) {
          if (id === 'inspect' && attempts === 1) {
            return { finishReason: 'tool_calls', toolCalls: [{ id: 'unauthorized', name: 'fs.write',
              arguments: { path: '../escape.txt', content: 'не писать' } }] };
          }
          return { finishReason: 'tool_calls', toolCalls: [{ id: 'write-' + id, name: 'fs.write',
            arguments: { path: id + '.txt', content: 'Подтверждён ' + id } }] };
        }
        if (id === 'inspect' && attempts === 2) {
          assert.match(messages.at(-1).content, /вне области/);
          return { finishReason: 'tool_calls', toolCalls: [{ id: 'write-' + id, name: 'fs.write',
            arguments: { path: id + '.txt', content: 'Подтверждён ' + id } }] };
        }
        executed.push(id);
        return { content: 'Этап готов', finishReason: 'stop', usage: { total_tokens: 40 } };
      },
    },
  });
  try {
    const run = await service.start({ convId, goal, constraints, config: settings({
      project, planner: 'deepseek', attempts: 2, testCommand: 'echo ok',
    }), providers: ['deepseek'] });
    assert.equal(run.status, 'paused');
    assert.equal(run.plannerUsed, 'local');
    assert.equal(planAttempts, 2);
    assert.equal(externalAttempts, 1);
    assert.ok(reports.some(({ phase, httpStatus }) => phase === 'external-planner' && httpStatus === 503));
    assert.ok(reports.some(({ phase, httpStatus }) => phase === 'local-planner' && httpStatus === 500));
    const all = await service.resume(convId);
    assert.equal(all.status, 'done');
    assert.deepEqual(executed, [...ids.slice(0, -1), 'tests', ...ids.slice(-1)]);
    assert.equal(all.tasks.find(({ id }) => id === 'ocr').attempts, 2);
    assert.equal(all.tasks.find(({ id }) => id === 'ffmpeg').attempts, 1);
    assert.ok(reports.some(({ phase }) => phase === 'stage-verification'));
    assert.equal(terminalRuns, 3); // Includes the final test after all artifacts exist.
    assert.ok(all.tasks.find(({ id }) => id === 'tests').result.checks.some(({ type }) => type === 'test'));
    assert.equal(fs.existsSync(path.join(dir, 'escape.txt')), false);
    await service.resume(convId);
    assert.deepEqual(executed, [...ids.slice(0, -1), 'tests', ...ids.slice(-1)]);
    fs.writeFileSync(path.join(root, 'ocr.txt'), 'Изменено вручную');
    const changed = await service.resume(convId);
    assert.equal(changed.tasks.find(({ id }) => id === 'ocr').status, 'blocked');
    assert.deepEqual(executed, [...ids.slice(0, -1), 'tests', ...ids.slice(-1)]);
  } finally {
    store.close();
    cfg.paths.projectsDir = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Progress Guard прекращает уникальное длинное рассуждение и ограничивает повтор', async () => {
  const dir = fs.mkdtempSync(path.join(tempRoot, 'lokalai-orchestration-guard-'));
  fs.mkdirSync(path.join(dir, 'guard'));
  const cfg = config.getConfig();
  const previous = cfg.paths.projectsDir;
  cfg.paths.projectsDir = dir;
  const store = createStore(':memory:');
  const convId = store.createConversation();
  const thinkModes = [];
  const reasoningBudgets = [];
  let calls = 0;
  const service = createProjectOrchestration({
    store, tools: (_, registry) => registry, reasoningSupport: () => true, context: () => 16384,
    providers: () => ({ autoDelegate: false }),
    model: { async local(_messages, opts) {
      if (!opts.tools) return { content: JSON.stringify({ tasks: [step('broken')] }) };
      calls++;
      thinkModes.push(opts.thinking);
      reasoningBudgets.push(opts.reasoningBudgetTokens);
      assert.ok(opts.maxReasoningBytes > 0);
      return { finishReason: 'reasoning-limit' };
    } },
  });
  try {
    await service.start({ convId, goal: 'Проект', config: settings({ project: 'guard', noProgress: 1, progressRetries: 0, attempts: 2 }), providers: [] });
    const result = await service.resume(convId);
    assert.equal(result.status, 'blocked');
    assert.equal(result.tasks[0].attempts, 1);
    assert.equal(calls, 2);
    assert.equal(result.tasks[0].diagnostic.code, 'LLM_REASONING_LIMIT');
    assert.ok(result.tasks[0].progressDiagnostics.every(r => r.cause === 'reasoning-limit' && r.stagnant === 0));
    await service.resume(convId);
    assert.equal(calls, 2);
    service.modify(convId, 'broken', 'retry');
    await service.resume(convId);
    assert.equal(calls, 3);
    assert.deepEqual(thinkModes, ['auto', 'off', 'off']);
    assert.deepEqual(reasoningBudgets, [384, 0, 0]);
  } finally {
    store.close();
    cfg.paths.projectsDir = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('этап с артефактом блокируется до вызова агента при доступе только на чтение', async (t) => {
  const { createWorkspacePermissions } = require('../core/workspace-permissions');
  const temp = fs.mkdtempSync(path.join(tempRoot, 'lokalai-orchestration-workspace-'));
  const root = path.join(temp, 'Рабочая директория');
  fs.mkdirSync(root);
  const permissions = createWorkspacePermissions(path.join(temp, 'permissions.json'));
  const workspaceId = permissions.add(root);
  const store = createStore(':memory:');
  t.after(() => { store.close(); fs.rmSync(temp, { recursive: true, force: true }); });
  const convId = store.createConversation();
  permissions.bind(convId, workspaceId);
  let calls = 0;
  const service = createProjectOrchestration({
    store, workspacePermissions: permissions, tools: (_, registry) => registry,
    context: () => 16384, providers: () => ({}),
    model: { async local(_, opts) {
      calls++;
      assert.ok(!opts.tools);
      return { content: JSON.stringify({ tasks: [step('t1'), step('t2', ['t1'])] }) };
    } },
  });
  const start = await service.start({ convId, workspaceId, root, goal: 'Сделай отчёт и экспорт',
    config: settings({ attempts: 2 }), providers: [] });
  assert.equal(start.status, 'paused');
  const run = await service.resume(convId);
  assert.equal(run.status, 'blocked');
  assert.equal(run.tasks[0].attempts, 1);
  assert.match(run.tasks[0].error, /ACCESS_DENIED.*create/);
  assert.equal(run.tasks[1].attempts, 0);
  assert.equal(calls, 1);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('повторное чтение с тем же SHA-256 не возвращает текст и не сбрасывает лимит бездействия', async (t) => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'lokalai-orchestration-read-'));
  const { createWorkspacePermissions } = require('../core/workspace-permissions');
  const workspacePermissions = createWorkspacePermissions(path.join(root, '.permissions.json'));
  const workspaceId = workspacePermissions.add(root);
  const store = createStore(':memory:');
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const convId = store.createConversation();
  workspacePermissions.bind(convId, workspaceId);
  workspacePermissions.set(workspaceId, { read: true, list: true, edit: true, create: true });
  fs.writeFileSync(path.join(root, 'read.txt'), 'Проверяемое содержимое');
  let calls = 0;
  const service = createProjectOrchestration({
    store, workspacePermissions, tools: (_, registry) => registry, context: () => 16384, providers: () => ({}),
    model: { async local(messages, opts) {
      if (!opts.tools) return { content: JSON.stringify({ tasks: [step('read')] }) };
      calls++;
      if (calls === 2) assert.match(messages.at(-1).content, /Проверяемое содержимое/);
      if (calls === 3) {
        assert.match(messages.at(-1).content, /"unchanged":true/);
        assert.doesNotMatch(messages.at(-1).content, /Проверяемое содержимое/);
      }
      return { finishReason: 'tool_calls', toolCalls: [{ id: 'read-' + calls, name: 'fs.read', arguments: { path: 'read.txt' } }] };
    } },
  });
  await service.start({ convId, root, workspaceId, goal: 'Прочитай и обнови файл',
    config: settings({ attempts: 1, noProgress: 2, progressRetries: 0 }), providers: [] });
  const run = await service.resume(convId);
  assert.equal(run.status, 'blocked');
  assert.equal(calls, 3);
  assert.equal(run.tasks[0].checkpoint.length, 1);
});

test('увеличение бюджета продолжает сохранённый план без повторного запуска завершённых этапов', async (t) => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'lokalai-orchestration-budget-'));
  const { createWorkspacePermissions } = require('../core/workspace-permissions');
  const workspacePermissions = createWorkspacePermissions(path.join(root, '.permissions.json'));
  const workspaceId = workspacePermissions.add(root);
  const db = path.join(root, 'state.sqlite');
  let store = createStore(db);
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const convId = store.createConversation();
  workspacePermissions.bind(convId, workspaceId);
  workspacePermissions.set(workspaceId, { read: true, list: true, edit: true, create: true, share: true });
  const calls = [];
  const reopen = () => createProjectOrchestration({
    store, workspacePermissions, tools: (_, registry) => registry, context: () => 16384, failure: report,
    providers: () => ({ autoDelegate: true, role: 'coordinator', providers: [{ id: 'deepseek' }], maxProviderRequests: 2 }),
    model: {
      async local(messages, opts) {
        assert.ok(store.getOrchestration(convId).localTokens > 0);
        if (!opts.tools) {
          calls.push('planner');
          return { content: JSON.stringify({ tasks: [step('first'), advice('review'), step('next', ['first'])] }),
            usage: { total_tokens: 19000 } };
        }
        const { task } = JSON.parse(messages.find(({ role }) => role === 'user').content);
        calls.push(task.id);
        if (messages.at(-1).role === 'tool') return { content: 'Готово', usage: { total_tokens: task.id === 'first' ? 5499 : 500 } };
        return { toolCalls: [{ id: task.id, name: 'fs.write', arguments: { path: task.artifacts[0], content: task.id } }],
          usage: { total_tokens: task.id === 'first' ? 5500 : 500 } };
      },
      async external() {
        return { content: JSON.stringify({ finding: 'review', nextStep: 'continue' }), usage: { total_tokens: 50000 } };
      },
    },
  });
  assert.equal(settings().tokenBudget, 1000000);
  assert.throws(() => settings({ tokenBudget: 29999 }), /tokenBudget/);
  assert.throws(() => settings({ tokenBudget: 10000001 }), /tokenBudget/);
  await reopen().start({ convId, root, workspaceId, goal: 'Проверка бюджета', config: settings({ tokenBudget: 30000, context: 10000, maxTasks: 3 }), providers: ['deepseek'] });
  const blocked = await reopen().resume(convId);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.localTokens, 29999);
  assert.equal(blocked.providerTokens, 50000);
  assert.equal(blocked.providerRequests, 1);
  assert.equal(blocked.tasks[2].diagnostic.code, 'PROJECT_BUDGET');
  assert.deepEqual(calls, ['planner', 'first', 'first']);
  const completedAt = blocked.tasks[0].completedAt;
  // Simulate a plan saved by the previous app version.
  delete blocked.config.tokenBudget;
  store.saveOrchestration(blocked);
  store.close();
  store = createStore(db);
  const service = reopen();
  assert.throws(() => service.increaseBudget(convId, 30000), /текущего лимита/);
  service.increaseBudget(convId, 40000);
  store.close();
  store = createStore(db);
  const restored = await reopen().resume(convId);
  assert.equal(restored.status, 'done', JSON.stringify({ errors: restored.errors, calls }));
  assert.equal(restored.config.tokenBudget, 40000);
  assert.equal(restored.localTokens, 30999);
  assert.equal(restored.providerTokens, 50000);
  assert.equal(restored.tasks[0].completedAt, completedAt);
  assert.deepEqual(calls, ['planner', 'first', 'first', 'next', 'next']);
});

test('аудит читает, перечисляет и ищет вне списка этапа, сохраняя область записи', async (t) => {
  const { createWorkspacePermissions } = require('../core/workspace-permissions');
  const temp = fs.mkdtempSync(path.join(tempRoot, 'lokalai-audit-'));
  const root = path.join(temp, 'Проект аудита');
  fs.mkdirSync(path.join(root, 'backend', 'app'), { recursive: true });
  fs.writeFileSync(path.join(root, 'PROJECT_MAP.md'), 'обзор');
  fs.writeFileSync(path.join(root, 'backend', 'app', 'models.py'), 'class Lecture');
  const store = createStore(':memory:');
  t.after(() => { store.close(); fs.rmSync(temp, { recursive: true, force: true }); });
  const manager = createWorkspacePermissions(path.join(temp, 'rights.json'));
  const id = manager.add(root);
  manager.set(id, { read: true, list: true, edit: true, create: true });
  const convId = store.createConversation();
  manager.bind(convId, id);
  fs.writeFileSync(path.join(root, 'audit.txt'), 'Черновик');
  const responses = [
    ['fs.list', { path: 'backend' }],
    ['fs.read', { path: 'PROJECT_MAP.md' }],
    ['fs.search', { path: 'backend', query: 'class Lecture' }],
    ['fs.edit', { path: 'backend/app/models.py', before: 'class Lecture', after: 'запрещено' }],
    ['fs.edit', { path: 'audit.txt', before: 'Черновик', after: 'Проверены PROJECT_MAP.md и backend/app/models.py' }],
  ];
  let count = 0;
  const checks = [/backend\/app/, /обзор/, /class Lecture/, /вне области записи/, /audit.txt/];
  const service = createProjectOrchestration({
    store, workspacePermissions: manager, context: () => 16384, providers: () => ({}), tools: (_, registry) => registry,
    model: { async local(messages, opts) {
      if (!opts.tools) return { content: JSON.stringify({ tasks: [step('audit')] }) };
      assert.equal(opts.reasoningBudgetTokens, undefined);
      if (count) assert.match(messages.at(-1).content, checks[count - 1]);
      if (count === responses.length) return { content: 'Готово' };
      const [name, args] = responses[count++];
      return { toolCalls: [{ id: 'tool-' + count, name, arguments: args }] };
    } },
  });
  const run = await service.start({ convId, workspaceId: id, root, providers: [], goal: 'Проверить структуру проекта',
    config: settings({ attempts: 1, noProgress: 6 }) });
  assert.equal(run.tasks.length, 1);
  assert.equal((await service.resume(convId)).status, 'done');
  assert.equal(fs.readFileSync(path.join(root, 'backend', 'app', 'models.py'), 'utf8'), 'class Lecture');
  assert.match(fs.readFileSync(path.join(root, 'audit.txt'), 'utf8'), /PROJECT_MAP/);
});

test('пользователь может дополнить заблокированный этап, сохраняя исходные контрольные точки', async (t) => {
  const store = createStore(':memory:');
  t.after(() => store.close());
  const convId = store.createConversation();
  const config = settings({ attempts: 1 });
  let baselineCalls = 0;
  const service = createOrchestrator({
    store, plan: async () => ({ tasks: [step('t1')] }),
    baseline: async (_, task) => Object.fromEntries(task.files.map((file) => [file, ++baselineCalls])),
    execute: async (_, task) => ({ expanded: task.artifacts.includes('extra.txt') }),
    verify: async (_, task, response) => {
      if (!response.expanded) throw new Error('Для результата нужен ещё один артефакт');
      assert.equal(task.baseline['t1.txt'], 1);
      assert.equal(task.baseline['extra.txt'], 3);
      return { checks: [] };
    },
  });
  await service.start({ convId, goal: 'Выполни этап', config, providers: [] });
  assert.equal((await service.resume(convId)).status, 'blocked');
  const extra = step('t1', [], {
    files: ['t1.txt', 'extra.txt'],
    artifacts: ['t1.txt', 'extra.txt'],
    criteria: [{ type: 'changed', path: 't1.txt' }, { type: 'changed', path: 'extra.txt' }],
  });
  assert.throws(() => service.edit(convId, { tasks: [{ ...extra, goal: 'Подменить цель' }] }), /начатого этапа/);
  const updated = service.edit(convId, { tasks: [extra] });
  assert.deepEqual(updated.tasks[0].artifacts, ['t1.txt', 'extra.txt']);
  service.modify(convId, 't1', 'retry');
  assert.equal((await service.resume(convId)).status, 'done');
});

test('зависимый этап получает контракт, а итоговая проверка отклоняет отсутствующий app.js', async (t) => {
  const { createWorkspacePermissions } = require('../core/workspace-permissions');
  const root = fs.mkdtempSync(path.join(tempRoot, 'lokalai-integration-'));
  const store = createStore(':memory:');
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const manager = createWorkspacePermissions(path.join(root, '.permissions.json'));
  const id = manager.add(root);
  const convId = store.createConversation();
  manager.bind(convId, id);
  manager.set(id, { read: true, list: true, create: true, edit: true, terminal: true, git: true });
  const signature = { kind: 'signature', path: 'server.js', text: 'function listTasks()' };
  const declared = [
    step('server', [], { files: ['server.js'], artifacts: ['server.js'], criteria: [{ type: 'javascript', path: 'server.js' }], contracts: [signature] }),
    step('page', ['server'], { files: ['index.html'], artifacts: ['index.html'], criteria: [{ type: 'changed', path: 'index.html' }] }),
  ];
  let requests = 0;
  let checks = 0;
  const service = createProjectOrchestration({
    store, workspacePermissions: manager, context: () => 16384, providers: () => ({}),
    tools: (_, registry) => registry.get('terminal.run') && !registry.get('fs.write') ?
      { call: async () => { checks++; return { ok: true, result: { exit: 0 } }; } } : registry,
    model: { async local(messages, opts) {
      if (!opts.tools) return { content: JSON.stringify({ tasks: declared }) };
      requests++;
      const input = JSON.parse(messages.find(({ role }) => role === 'user').content);
      if (input.task.id === 'page') assert.deepEqual(input.dependencies[0].contracts, [signature]);
      if (messages.at(-1).role === 'tool') return { content: 'Готово' };
      const content = input.task.id === 'server' ? 'function listTasks() { return []; }' : '<script src="app.js"></script>';
      return { toolCalls: [{ id: input.task.id, name: 'fs.write', arguments: { path: input.task.artifacts[0], content } }] };
    } },
  });
  await service.start({ convId, workspaceId: id, root, providers: [], goal: 'Собери приложение', config: settings() });
  const missing = await service.resume(convId);
  assert.equal(missing.status, 'blocked');
  assert.match(missing.integration.error, /app\.js/);
  assert.ok(missing.tasks.every(({ status }) => status === 'done'));
  fs.writeFileSync(path.join(root, 'app.js'), '// added by the user\n');
  const done = await service.resume(convId);
  assert.equal(done.status, 'done');
  assert.equal(done.integration.commandChecked, false);
  assert.equal(checks, 0);
  assert.equal(requests, 4);
});

test('autonomous recovery verifies the saved stage without repeating its writes and honors its original deadline', async (t) => {
  const store = createStore(':memory:');
  t.after(() => store.close());
  const convId = store.createConversation();
  const calls = [];
  const service = createOrchestrator({
    store, plan: () => ({ tasks: [step('first'), step('check', ['first'], { criteria: [{ type: 'changed', path: 'check.txt' }, { type: 'test' }] })] }),
    baseline: () => ({}), revalidate() {},
    execute(_run, task) { calls.push('write:' + task.id); return { progress: true }; },
    verify(_run, task) { calls.push('verify:' + task.id); return {}; },
    integrate() { calls.push('integration'); return {}; },
  });
  const plan = await service.start({ convId, goal: 'Проверить автономное восстановление',
    config: settings({ mode: 'autonomous', testCommand: 'node --check check.js' }), providers: [] });
  plan.status = 'running';
  plan.backgroundActive = true;
  plan.backgroundDeadlineAt = Date.now() + 30000;
  plan.tasks[0].status = 'done';
  plan.tasks[1].status = 'verifying';
  plan.tasks[1].baseline = {};
  plan.tasks[1].checkpoint = [{ type: 'write', path: 'check.txt', hash: 'fixture' }];
  plan.tasks[1].verificationPending = true;
  store.saveOrchestration(plan);
  assert.equal((await service.resume(convId)).status, 'done');
  assert.deepEqual(calls, ['verify:check', 'integration']);

  plan.status = 'running';
  plan.backgroundDeadlineAt = Date.now() - 1;
  plan.tasks[1].status = 'pending';
  store.saveOrchestration(plan);
  const expired = await service.resume(convId);
  assert.equal(expired.stopReason, 'time-limit');
  assert.equal(expired.status, 'paused');
  assert.deepEqual(calls, ['verify:check', 'integration']);
});

test('техническое задание на 100000 символов сохраняется и доходит до автономного планировщика', async (t) => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'lokalai-long-project-'));
  const permissions = require('../core/workspace-permissions').createWorkspacePermissions(path.join(root, '.permissions.json'));
  const workspaceId = permissions.add(root);
  const store = createStore(':memory:');
  t.after(() => { store.close(); fs.rmSync(root, { force: true, recursive: true }); });
  const convId = store.createConversation();
  permissions.bind(convId, workspaceId);
  permissions.set(workspaceId, { read: true, list: true, edit: true, create: true });
  const prefix = 'Реализуй приложение. ';
  const suffix = ' Конец';
  const goal = prefix + 'x'.repeat(100000 - prefix.length - suffix.length) + suffix;
  let stageCalls = 0;
  const service = createProjectOrchestration({
    store, workspacePermissions: permissions, tools: (_, registry) => registry,
    context: () => 131072, providers: () => ({ providers: [] }),
    model: { async local(messages, opts) {
      if (!opts.tools) {
        assert.equal(opts.contextBudget, 131072);
        assert.ok(messages[0].content.includes(JSON.stringify(goal)));
        return { content: JSON.stringify({ tasks: [step('long')] }) };
      }
      assert.equal(JSON.parse(messages.find(({ role }) => role === 'user').content).goal, goal);
      if (++stageCalls === 1) return { toolCalls: [{ id: 'write', name: 'fs.write',
        arguments: { path: 'long.txt', content: 'Готово' } }] };
      return { content: 'Готово' };
    } },
  });
  const run = await service.start({ convId, workspaceId, root, goal,
    config: settings({ mode: 'autonomous' }), providers: [] });
  assert.equal(run.status, 'paused');
  assert.equal(store.getOrchestration(convId).goal, goal);
  const completed = await service.resume(convId);
  assert.equal(completed.status, 'done');
  assert.equal(fs.readFileSync(path.join(root, 'long.txt'), 'utf8'), 'Готово');
});

test('DeepSeek repairs a rejected Android plan and local discovery continues with validated write scope', async (t) => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'lokalai-android-repair-'));
  const permissions = require('../core/workspace-permissions').createWorkspacePermissions(path.join(root, '.permissions.json'));
  const workspaceId = permissions.add(root);
  const store = createStore(':memory:');
  t.after(() => { store.close(); fs.rmSync(root, { force: true, recursive: true }); });
  const convId = store.createConversation();
  permissions.bind(convId, workspaceId);
  permissions.set(workspaceId, { read: true, list: true, edit: true, create: true, share: true });
  const file = 'app/src/main/AndroidManifest.xml';
  fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), '<manifest/>');
  const discovery = step('inspect', [], { discovery: true, files: [], artifacts: [], criteria: [{ type: 'discovery' }] });
  const repair = step('repair', ['inspect'], { files: [file], artifacts: [file], criteria: [{ type: 'changed', path: file }] });
  let attempts = 0;
  let read = false;
  let write = false;
  const service = createProjectOrchestration({
    store, workspacePermissions: permissions, tools: (_, registry) => registry,
    context: () => 131072, providers: () => ({ autoDelegate: true, role: 'coordinator', maxProviderRequests: 2, providers: [{ id: 'deepseek' }] }),
    model: {
      async external(_id, source, prompt) {
        assert.equal(source, 'deepseek');
        if (++attempts === 1) return { content: JSON.stringify({ tasks: [step('broken', [], { artifacts: [file] })] }) };
        assert.match(prompt, /tasks\[0\]\.artifacts\[0\]/);
        assert.match(prompt, /AndroidManifest\.xml/);
        assert.match(prompt, /отсутствует в files/);
        return { content: JSON.stringify({ tasks: [discovery] }) };
      },
      async local(messages, opts) {
        if (!opts.tools) {
          assert.match(messages[0].content, /Обследование завершено/);
          assert.match(messages[0].content, /Предлагаю исправить/);
          return { content: JSON.stringify({ tasks: [{ ...repair, dependencies: [] }] }) };
        }
        const input = JSON.parse(messages.find(({ role }) => role === 'user').content);
        const names = opts.tools.map(({ function: tool }) => tool.name);
        if (input.task.id === 'inspect') {
          assert.deepEqual(names.sort(), ['fs.list', 'fs.read', 'fs.search']);
          if (!read) {
            read = true;
            return { toolCalls: [{ id: 'read', name: 'fs.read', arguments: { path: file } }] };
          }
          return { content: 'Предлагаю исправить ' + file };
        }
        assert.ok(names.includes('fs.write'));
        if (!write) {
          write = true;
          return { toolCalls: [{ id: 'write', name: 'fs.write', arguments: { path: file, content: '<manifest package="example.demo"/>' } }] };
        }
        return { content: 'Манифест исправлен' };
      },
    },
  });
  const start = await service.start({ convId, workspaceId, root, goal: 'Исправь Android-проект',
    config: settings({ mode: 'project', planner: 'deepseek' }), providers: ['deepseek'] });
  assert.equal(attempts, 2);
  assert.equal(start.planningAttempts[0].value, JSON.stringify(file));
  assert.equal(start.planningAttempts[0].field, 'tasks[0].artifacts[0]');
  assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), '<manifest/>');
  const finished = await service.resume(convId);
  assert.equal(finished.status, 'done');
  assert.match(finished.tasks[0].result.finding, /AndroidManifest/);
  assert.deepEqual(finished.tasks[1].dependencies, ['inspect']);
  assert.equal(finished.tasks[1].status, 'done');
  assert.match(fs.readFileSync(path.join(root, file), 'utf8'), /example.demo/);
});

test('plan validation identifies indexed artifact, dependency and criterion values', () => {
  const verify = (task, extra = []) => validatePlan({ tasks: [task, ...extra] }, settings(), []);
  assert.throws(() => verify(step('a', [], { artifacts: ['app/src/**'] })), { field: 'tasks[0].artifacts[0]', value: 'app/src/**' });
  assert.throws(() => verify(step('a', ['missing'])), { field: 'tasks[0].dependencies[0]', value: 'missing' });
  assert.throws(() => verify(step('a', ['b']), [step('b', ['a'])]), { field: 'tasks[1].dependencies[0]', value: 'a' });
  assert.throws(() => verify(step('a', [], { criteria: [{ type: 'changed', path: 'b.txt' }] })),
    { field: 'tasks[0].criteria[0].path', value: 'b.txt' });
});

test('baseline distinguishes absent input from a new artifact and reports a relative path', async (t) => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'lokalai-baseline-diagnostic-'));
  const permissions = require('../core/workspace-permissions').createWorkspacePermissions(path.join(root, '.permissions.json'));
  const id = permissions.add(root);
  permissions.set(id, { read: true, list: true, create: true, edit: true });
  const store = createStore(':memory:');
  t.after(() => { store.close(); fs.rmSync(root, { force: true, recursive: true }); });
  const convId = store.createConversation();
  permissions.bind(convId, id);
  const service = createProjectOrchestration({
    store, workspacePermissions: permissions, tools: (_, registry) => registry,
    failure: report, context: () => 32768, providers: () => ({}),
    model: { async local(_messages, options) {
      assert.equal(options.tools, undefined);
      return { content: JSON.stringify({ tasks: [step('audit', [], {
        files: ['app/Missing.kt', 'reports/new.txt'], artifacts: ['reports/new.txt'],
        criteria: [{ type: 'changed', path: 'reports/new.txt' }],
      })] }) };
    } },
  });
  await service.start({ convId, workspaceId: id, root, goal: 'Обследуй Android', config: settings({ attempts: 1 }), providers: [] });
  const stopped = await service.resume(convId);
  const diagnostic = stopped.tasks[0].diagnostic;
  assert.equal(diagnostic.phase, 'stage-start');
  assert.equal(diagnostic.code, 'ENOENT');
  assert.equal(diagnostic.operation, 'baseline.read');
  assert.equal(diagnostic.path, 'app/Missing.kt');
  assert.match(diagnostic.stack, /main\/project-orchestration\.js/);
  assert.ok(!JSON.stringify(diagnostic).includes(root));
  assert.equal(report(Object.assign(new Error('secret contents'), { code: 'ENOENT', operation: 'baseline.read',
    projectFile: 'config/api_key.txt' }), 'stage-start').path, 'config/[скрыто]');
});

test('preflight waits for producers and recovers a persisted speculative denial', async (t) => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'lokalai-dependent-preflight-'));
  const database = path.join(root, 'state.sqlite');
  let store = createStore(database);
  t.after(() => { store.close(); fs.rmSync(root, { force: true, recursive: true }); });
  const convId = store.createConversation();
  const created = path.join(root, 'producer.txt');
  const checks = [];
  const open = () => createOrchestrator({
    store, plan: () => ({ tasks: [step('producer'), step('consumer', ['producer'])] }),
    async prepare(_run, task) {
      if (!task) return null;
      checks.push(task.id);
      if (task.id === 'consumer' && !fs.existsSync(created)) throw new Error('Вход ещё не создан');
      return null;
    },
    baseline: () => ({}), verify: () => ({ checks: [] }), revalidate() {},
    execute(_run, task) {
      if (task.id === 'producer') fs.writeFileSync(created, 'Готово');
      else assert.equal(fs.readFileSync(created, 'utf8'), 'Готово');
      return {};
    },
  });
  const run = await open().start({ convId, root, goal: 'Обнови проект', config: settings({ mode: 'autonomous' }), providers: [] });
  Object.assign(run.tasks[1], { status: 'blocked', preflightBlocked: true, error: 'Старая ошибка', blocker: { code: 'APPROVAL_REQUIRED' } });
  store.saveOrchestration(run);
  store.close();
  store = createStore(database);
  const resumed = await open().resume(convId);
  assert.equal(resumed.status, 'done');
  assert.equal(resumed.tasks[1].error, null);
  assert.equal(resumed.tasks[1].attempts, 1);
  assert.equal(checks.filter((id) => id === 'consumer').length, 1);
  assert.deepEqual(resumed.tasks.map(({ status }) => status), ['done', 'done']);
});

test('повтор после отказа в проверке сохраняет выполненную работу и исходную ошибку LLM', async () => {
  const store = createStore(':memory:');
  const convId = store.createConversation();
  let executions = 0;
  let verifications = 0;
  const flow = createOrchestrator({
    store, failure: report, plan: () => ({ tasks: [step('first')] }),
    baseline: () => ({}), revalidate() {},
    execute() {
      if (++executions === 1) {
        throw Object.assign(new Error('Upstream error'), {
          code: 'LLM_HTTP_ERROR', httpStatus: 503, stopReason: 'llm-error', checkpoint: { tokens: 120 },
        });
      }
      return { progress: true, tokens: 20 };
    },
    verify() {
      if (++verifications === 1) throw Object.assign(new Error('Denied'), { code: 'APPROVAL_REQUIRED' });
      return { checks: [] };
    },
  });
  await flow.start({ convId, goal: 'Восстанови проект', config: settings({ mode: 'project', attempts: 3 }), providers: [] });
  let run = await flow.resume(convId);
  assert.equal(run.tasks[0].diagnostic.httpStatus, 503);
  assert.equal(run.tasks[0].status, 'blocked');
  assert.equal(executions, 1);
  flow.modify(convId, 'first', 'retry');
  run = await flow.resume(convId);
  assert.equal(run.tasks[0].diagnostic.code, 'APPROVAL_REQUIRED');
  flow.modify(convId, 'first', 'retry');
  run = await flow.resume(convId);
  assert.equal(run.tasks[0].status, 'done');
  assert.equal(run.tasks[0].diagnostic, undefined);
  assert.equal(run.tasks[0].tokens, 140);
  assert.equal(executions, 2);
  assert.equal(verifications, 2);
});

test('пустой доверенный проект проходит обследование и создаёт артефакт без Gradle и терминала', async (t) => {
  const parent = fs.mkdtempSync(path.join(tempRoot, 'lokalai-empty-project-'));
  const root = path.join(parent, 'project');
  fs.mkdirSync(root);
  const permissions = require('../core/workspace-permissions').createWorkspacePermissions(path.join(parent, 'permissions.json'));
  const workspaceId = permissions.add(root);
  const store = createStore(':memory:');
  t.after(() => { store.close(); fs.rmSync(parent, { force: true, recursive: true }); });
  const convId = store.createConversation();
  permissions.bind(convId, workspaceId);
  permissions.set(workspaceId, { read: true, list: true, create: true });
  const discovery = step('inspect', [], { discovery: true, files: [], artifacts: [], criteria: [{ type: 'discovery' }] });
  const artifact = step('report', [], { files: ['companies.json'], artifacts: ['companies.json'], criteria: [{ type: 'json', path: 'companies.json' }] });
  let calls = 0;
  let unknownProgress;
  const service = createProjectOrchestration({
    store, workspacePermissions: permissions, tools: (_, registry) => registry,
    context: () => 131072, providers: () => ({ maxProviderRequests: 0, providers: [] }),
    model: { async local(messages, opts) {
      if (!opts.tools) {
        if (++calls === 1) return { content: JSON.stringify({ tasks: [discovery] }) };
        const saved = store.getOrchestration(convId);
        unknownProgress = require('../core/task-progress').progressSnapshot(saved).percent;
        if (calls === 2) return { content: JSON.stringify({ tasks: [{ ...artifact, artifacts: ['../escape.json'] }] }) };
        assert.match(messages[0].content, /tasks\[0\]\.artifacts\[0\]/);
        return { content: JSON.stringify({ tasks: [artifact] }) };
      }
      assert.ok(!opts.tools.some(({ function: tool }) => tool.name === 'web.search'));
      const input = JSON.parse(messages.find(({ role }) => role === 'user').content);
      if (messages.at(-1).role === 'tool') return { content: input.task.id === 'inspect' ? 'Папка пуста. Создать companies.json.' : 'Таблица сохранена.' };
      return { toolCalls: [input.task.id === 'inspect'
        ? { id: 'list', name: 'fs.list', arguments: { path: '.' } }
        : { id: 'write', name: 'fs.write', arguments: { path: 'companies.json', content: '[{"name":"Fixture"}]' } }] };
    } },
  });
  await service.start({ convId, workspaceId, root, goal: 'Создай реестр компаний', config: settings({ mode: 'autonomous' }), providers: [] });
  const result = await service.resume(convId);
  assert.equal(unknownProgress, null);
  assert.equal(result.status, 'done');
  assert.equal(calls, 3);
  assert.equal(result.integration.commandChecked, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'companies.json'), 'utf8')), [{ name: 'Fixture' }]);
  assert.equal(fs.existsSync(path.join(parent, 'escape.json')), false);
});

test('этап меняет стратегию после промежуточного текста и выполняет 120 инструментальных действий', async (t) => {
  const parent = fs.mkdtempSync(path.join(tempRoot, 'lokalai-long-stage-'));
  const root = path.join(parent, 'project');
  fs.mkdirSync(root);
  for (let i = 0; i < 120; i++) fs.writeFileSync(path.join(root, 'input-' + i + '.txt'), 'result ' + i);
  const permissions = require('../core/workspace-permissions').createWorkspacePermissions(path.join(parent, 'permissions.json'));
  const workspaceId = permissions.add(root);
  const store = createStore(':memory:');
  t.after(() => { store.close(); fs.rmSync(parent, { force: true, recursive: true }); });
  const convId = store.createConversation();
  permissions.bind(convId, workspaceId);
  permissions.set(workspaceId, { read: true, list: true, create: true });
  const task = step('report');
  let reads = 0;
  let next = 0;
  let changedStrategy = false;
  const service = createProjectOrchestration({
    store, workspacePermissions: permissions, tools: (_, registry) => registry,
    context: () => 131072, providers: () => ({}),
    model: { async local(messages, opts) {
      if (!opts.tools) return { content: JSON.stringify({ tasks: [task] }) };
      if (next++ === 0) return { content: 'Сначала изучу входные файлы.' };
      if (next === 2) {
        changedStrategy = messages.at(-1).content.includes('Не повторяй');
        assert.equal(opts.thinking, 'off');
      }
      if (reads < 120) {
        const i = reads++;
        return { toolCalls: [{ id: 'read-' + i, name: 'fs.read', arguments: { path: 'input-' + i + '.txt' } }] };
      }
      if (next === 122) return { toolCalls: [{ id: 'save', name: 'fs.write', arguments: { path: 'report.txt', content: '120 записей' } }] };
      return { content: '## Отчёт\n\n- Прочитано 120 файлов.' };
    } },
  });
  await service.start({ convId, workspaceId, root, goal: 'Проверь файлы и подготовь отчёт', config: settings({
    mode: 'autonomous', steps: 140, tokenBudget: 3000000, noProgress: 1, progressRetries: 1,
  }), providers: [] });
  const run = await service.resume(convId);
  assert.equal(run.status, 'done', JSON.stringify([run.tasks[0].diagnostic, run.tasks[0].progressDiagnostics?.at(-1), reads]));
  assert.equal(changedStrategy, true);
  assert.equal(reads, 120);
  assert.equal(run.tasks[0].progressQueries, 123);
  assert.equal(run.tasks[0].progressDiagnostics.at(-1).response, 'verified-text');
  assert.match(run.tasks[0].result.finding, /^## Отчёт/);
  assert.equal(fs.readFileSync(path.join(root, 'report.txt'), 'utf8'), '120 записей');
});

test('сохранённые лимиты применяются только к незавершённым этапам приостановленного плана', async (t) => {
  const store = createStore(':memory:');
  t.after(() => store.close());
  const convId = store.createConversation();
  const flow = createOrchestrator({
    store, plan: () => ({ tasks: [step('first'), step('next', ['first'])] }),
    baseline: () => ({}), execute() {}, verify() {}, revalidate() {},
  });
  const plan = await flow.start({ convId, goal: 'Проверка лимитов', config: settings(), providers: [] });
  plan.tasks[0].status = 'done';
  store.saveOrchestration(plan);
  flow.setProgressLimits(convId, { steps: 140, noProgress: 6, progressRetries: 2 });
  const updated = flow.get(convId);
  assert.deepEqual(updated.tasks.map(({ steps }) => steps), [12, 140]);
  assert.equal(updated.config.noProgress, 6);
  assert.equal(updated.config.progressRetries, 2);
});

test('партии сохраняются перед сбоем второго источника, 198 из примерно 200 проходят объективную проверку', async (t) => {
  const parent = fs.mkdtempSync(path.join(tempRoot, 'lokalai-durable-results-'));
  const root = path.join(parent, 'project');
  fs.mkdirSync(root);
  const permissions = require('../core/workspace-permissions').createWorkspacePermissions(path.join(parent, 'permissions.json'));
  const workspaceId = permissions.add(root);
  const db = path.join(parent, 'state.sqlite');
  let store = createStore(db);
  t.after(() => { store.close(); fs.rmSync(parent, { force: true, recursive: true }); });
  const convId = store.createConversation();
  permissions.bind(convId, workspaceId);
  permissions.set(workspaceId, { read: true, list: true, create: true, edit: true });
  const file = 'companies.json';
  const criterion = { type: 'records', path: file, key: 'id', target: 200, quantity: 'approximate', tolerance: 2, required: ['name'] };
  const task = step('research', [], { files: [file], artifacts: [file], criteria: [criterion] });
  const batch = (start, count) => Array.from({ length: count }, (_, n) => ({ id: start + n, name: 'Организация ' + (start + n) }));
  let request = 0;
  let finalization = false;
  const reopen = () => createProjectOrchestration({
    store, workspacePermissions: permissions, tools: (_, registry) => registry,
    context: () => 131072, providers: () => ({}),
    model: { async local(messages, options) {
      if (!options.tools) return { content: JSON.stringify({ tasks: [task] }) };
      request++;
      if (request === 2) throw Object.assign(new Error('Источник недоступен'), { code: 'LLM_HTTP_ERROR' });
      if (request === 3) {
        const input = JSON.parse(messages.find(({ role }) => role === 'user').content);
        assert.equal(input.records[0].complete, 120);
      }
      if (request === 4) {
        finalization = messages.at(-1).content.includes('Количественные критерии по сохранённым данным выполнены');
        return { content: 'Проверены 198 записей.' };
      }
      return { toolCalls: [{ id: 'merge-' + request, name: 'data.merge', arguments: {
        path: file, records: request === 1 ? batch(0, 120) : [...batch(119, 1), ...batch(120, 78)],
      } }] };
    } },
  });
  const initial = reopen();
  await initial.start({ convId, workspaceId, root, goal: 'Собери около 200 организаций', config: settings({ mode: 'autonomous' }), providers: [] });
  assert.equal((await initial.resume(convId)).status, 'blocked');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, file))).length, 120);
  store.close();
  store = createStore(db);
  const restored = reopen();
  restored.modify(convId, 'research', 'retry');
  const result = await restored.resume(convId);
  assert.equal(result.status, 'done', JSON.stringify(result.tasks[0].diagnostic));
  assert.equal(finalization, true);
  assert.equal(result.tasks[0].recordMetrics[file].total, 198);
  const records = JSON.parse(fs.readFileSync(path.join(root, file)));
  assert.equal(records.length, 198);
  const { evaluateRecords } = require('../core/project-records');
  assert.equal(evaluateRecords(records, { ...criterion, quantity: 'exact' }).ok, false);
});

test('отчёт Discovery в пустом проекте ведёт к созданию и компиляции программы, включая восстановление nightly.110', async t => {
  const parent = fs.mkdtempSync(path.join(tempRoot, 'lokalai-discovery-code-'));
  const root = path.join(parent, 'project');
  fs.mkdirSync(root);
  const permissions = require('../core/workspace-permissions').createWorkspacePermissions(path.join(parent, 'permissions.json'));
  const workspaceId = permissions.add(root);
  const database = path.join(parent, 'history.sqlite');
  let store = createStore(database);
  t.after(() => { store.close(); fs.rmSync(parent, { force: true, recursive: true }); });
  const convId = store.createConversation();
  permissions.bind(convId, workspaceId);
  permissions.set(workspaceId, { read: true, list: true, create: true });
  const goal = ['Исходная команда\nРазработай приложение', 'Цель\nСоздай программу вычисления ответа',
    'Артефакты\nanswer.js', 'Критерии\nПрограмма возвращает 42', 'Этапы\n1. Создать проект\n2. Задать имя\n3. Сохранить метаданные\n4. Создать модуль\n5. Вычислить ответ\n6. Вернуть число\n7. Прочитать исходник\n8. Скомпилировать\n9. Проверить программу (после 8)'].join('\n\n');
  const output = (id, file, dependencies, type) => step(id, dependencies, {
    files: [file], artifacts: [file], criteria: [{ type, path: file }],
  });
  const report = output('inspect', 'project-discovery.md', [], 'changed');
  const implementation = [
    output('init', 'package.json', [], 'json'),
    output('code', 'answer.js', ['init'], 'javascript'),
    step('compile', ['code'], { files: ['answer.js'], artifacts: [], criteria: [{ type: 'javascript', path: 'answer.js' }] }),
  ];
  implementation[0].covers = [1, 2, 3];
  implementation[1].covers = [4, 5, 6];
  implementation[2].covers = [7, 8, 9];
  const contents = { inspect: 'Папка пуста. Создать проект.', init: '{"name":"example"}', code: '6 * 7' };
  let plans = 0;
  let checkpoint;
  let rejectContinuation = false;
  const open = () => createProjectOrchestration({
    store, workspacePermissions: permissions, tools: (_, registry) => registry,
    context: () => 131072, providers: () => ({ providers: [] }),
    model: { async local(messages, opts) {
      if (!opts.tools) {
        assert.ok(messages[0].content.includes(JSON.stringify(goal)));
        if (++plans === 1) return { content: JSON.stringify({ tasks: [report] }) };
        checkpoint = store.getOrchestration(convId);
        assert.equal(require('../core/task-progress').progressSnapshot(checkpoint).percent, 0);
        assert.equal(checkpoint.tasks[0].status, 'done');
        return { content: JSON.stringify({ tasks: rejectContinuation ? [report] : implementation }) };
      }
      const input = JSON.parse(messages.find(m => m.role === 'user').content);
      assert.equal(input.goal, goal);
      const { id, files } = input.task;
      const calls = messages.filter(m => m.role === 'tool').length;
      if (id === 'inspect' && !calls) return { toolCalls: [{ id: 'list', name: 'fs.list', arguments: { path: '.' } }] };
      if (calls === Number(id === 'inspect')) return { toolCalls: [{ id: 'file', name: id === 'compile' ? 'fs.read' : 'fs.write',
        arguments: { path: files[0], ...(contents[id] ? { content: contents[id] } : {}) } }] };
      return { content: 'Проверено ' + id };
    } },
  });
  const service = open();
  await service.start({ convId, workspaceId, root, goal, config: settings({ mode: 'autonomous' }), providers: [] });
  const result = await service.resume(convId);
  assert.equal(result.tasks.length, 4, JSON.stringify(result.integration));
  assert.equal(result.status, 'done', JSON.stringify(result.tasks.map(task => task.error)));
  assert.equal(result.tasks.at(-1).result.checks[0].type, 'javascript');
  const script = new (require('node:vm').Script)(fs.readFileSync(path.join(root, 'answer.js'), 'utf8'));
  assert.equal(script.runInNewContext(), 42);
  assert.equal(require('../core/task-progress').progressSnapshot(result).percent, 100);

  // Reopen the persisted single-stage plan as written by nightly.110.
  delete checkpoint.specification;
  delete checkpoint.tasks[0].preliminary;
  checkpoint.status = 'done';
  checkpoint.integration = { status: 'done' };
  delete checkpoint.backgroundActive;
  store.saveOrchestration(checkpoint);
  store.close();
  store = createStore(database);
  const restored = open();
  const saved = restored.get(convId);
  assert.equal(saved.status, 'paused');
  assert.equal(saved.localTokens, checkpoint.localTokens);
  assert.equal(saved.specification.stages.length, 9);
  assert.deepEqual(saved.specification.criteria, ['Программа возвращает 42']);
  assert.equal(require('../core/task-progress').progressSnapshot(saved).total, 9);
  assert.throws(() => require('../core/orchestrator').checkCoverage(saved, implementation.slice(0, 2), true), /План не охватывает/);
  assert.equal(saved.goal, goal);
  rejectContinuation = true;
  const blocked = await restored.resume(convId);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.integration.code, 'PLAN_CONTINUATION_FAILED');
  assert.equal(blocked.tasks[0].attempts, 1);
  rejectContinuation = false;
  // Simulate the original environment where only the discovery report existed.
  fs.unlinkSync(path.join(root, 'answer.js'));
  fs.unlinkSync(path.join(root, 'package.json'));
  const repaired = await restored.resume(convId);
  assert.equal(repaired.status, 'done', JSON.stringify(repaired.integration));
  assert.equal(repaired.tasks[0].attempts, 1);
  assert.equal(fs.readFileSync(path.join(root, 'answer.js'), 'utf8'), contents.code);

  // The text sources alone cannot satisfy a specification requiring a build output.
  repaired.status = 'paused';
  repaired.specification.artifacts.push('build/answer.jar');
  repaired.specification.buildOutputs.push('build/answer.jar');
  store.saveOrchestration(repaired);
  const incomplete = await restored.resume(convId);
  assert.equal(incomplete.status, 'blocked');
  assert.match(incomplete.integration.error, /answer\.jar/);
  assert.ok(require('../core/task-progress').progressSnapshot(incomplete).percent < 100);
});

test('Продолжи после блокировки и повторного открытия SQLite использует тот же этап и актуальные указания', async t => {
  const parent = fs.mkdtempSync(path.join(tempRoot, 'lokalai-project-dialog-'));
  const root = path.join(parent, 'project');
  fs.mkdirSync(root);
  const permissions = require('../core/workspace-permissions').createWorkspacePermissions(path.join(parent, 'permissions.json'));
  const workspaceId = permissions.add(root);
  const file = path.join(parent, 'history.sqlite');
  let store = createStore(file);
  t.after(() => { store.close(); fs.rmSync(parent, { force: true, recursive: true }); });
  const convId = store.createConversation();
  permissions.bind(convId, workspaceId);
  permissions.set(workspaceId, { read: true, list: true, create: true });
  const { projectIntent } = require('../core/orchestrator');
  const { progressSnapshot } = require('../core/task-progress');
  const writes = [];
  const observed = [];
  let plans = 0;
  let service;
  let first = true;
  let live = false;
  const open = () => createProjectOrchestration({
    store, workspacePermissions: permissions, tools: (_, registry) => registry,
    changed() { observed.push(progressSnapshot(store.getOrchestration(convId))); },
    context: () => 131072, providers: () => ({ providers: [] }),
    model: { async local(messages, opts) {
      if (!opts.tools) {
        plans++;
        return { content: JSON.stringify({ tasks: [step('init'), step('research', ['init'])] }) };
      }
      const input = JSON.parse(messages.find(m => m.role === 'user').content);
      const id = input.task.id;
      if (messages.at(-1).role === 'tool') return { content: 'Проверено' };
      if (id === 'research') {
        if (first) {
          first = false;
          throw Object.assign(new Error('Нужны данные'), { code: 'PROJECT_NO_PROGRESS' });
        }
        assert.equal(input.updates[0].text, 'Используй локальные данные');
        assert.equal(input.dependencies[0].id, 'init');
        assert.ok(opts.tools.some(tool => tool.function.name === 'fs.read'));
        assert.ok(!opts.tools.some(tool => ['terminal.run', 'web.search'].includes(tool.function.name)));
        if (!live) {
          live = true;
          const run = service.get(convId);
          service.projectMessage(convId, 'Исправь заголовок', 'live', run.id);
          await assert.rejects(service.resume(convId), /уже выполняется/);
          return { toolCalls: [{ id: 'old', name: 'fs.write', arguments: { path: 'research.txt', content: 'устарело' } }] };
        }
        assert.equal(input.updates[1].text, 'Исправь заголовок');
        assert.equal(fs.existsSync(path.join(root, 'research.txt')), false);
      }
      writes.push(id);
      return { toolCalls: [{ id, name: 'fs.write', arguments: { path: id + '.txt', content: 'Итог ' + id } }] };
    } },
  });
  service = open();
  await service.start({ convId, workspaceId, root, goal: 'Обработай материалы', config: settings({ mode: 'autonomous', attempts: 1 }), providers: [] });
  const blocked = await service.resume(convId);
  assert.equal(blocked.status, 'blocked');
  assert.equal(projectIntent(blocked, 'Продолжи выполнение текущего этапа'), 'resume');
  assert.equal(projectIntent(blocked, 'Что такое Java?'), 'chat');
  assert.equal(projectIntent(blocked, 'Исправь Android приложение заново'), null);
  service.projectMessage(convId, 'Используй локальные данные', 'fix', blocked.id);
  assert.ok(service.projectMessage(convId, 'Используй локальные данные', 'fix', blocked.id).duplicate);
  store.close();
  store = createStore(file);
  service = open();
  assert.equal(service.get(convId).updates.length, 1);
  assert.equal(projectIntent(service.get(convId), 'Продолжи'), 'resume');
  service.projectMessage(convId, 'Продолжи', 'retry', blocked.id);
  const done = await service.resume(convId);
  assert.equal(done.status, 'done', JSON.stringify(done.errors));
  assert.equal(done.id, blocked.id);
  assert.equal(plans, 1);
  assert.deepEqual(writes, ['init', 'research']);
  assert.ok(done.tasks[1].checkpoint.some(item => item.type === 'write'));
  assert.ok(observed.some(item => item.percent === 50));
  assert.equal(observed.at(-1).percent, 100);
  assert.deepEqual(store.listMessages(convId).filter(m => m.role === 'user').map(m => m.content),
    ['Используй локальные данные', 'Продолжи', 'Исправь заголовок']);
});

test('недоступная вспомогательная консультация передаёт запасной способ исполнителю', async t => {
  const store = createStore(':memory:');
  t.after(() => store.close());
  const convId = store.createConversation();
  const research = { ...advice('research'), optionalResearch: 'Использовать локальную документацию' };
  const service = createOrchestrator({
    store, plan: () => ({ tasks: [research, step('code', ['research'])] }),
    baseline: () => ({}), verify: () => ({ checks: [] }),
    execute(run, task, input) {
      if (task.id === 'research') throw new Error('Провайдер недоступен');
      assert.equal(input.alternatives[0].strategy, research.optionalResearch);
      return { progress: true };
    },
  });
  await service.start({ convId, goal: 'Проект', config: settings(), providers: ['deepseek'] });
  const done = await service.resume(convId);
  assert.deepEqual(done.tasks.map(task => task.status), ['skipped', 'done']);
  assert.equal(require('../core/task-progress').progressSnapshot(done).percent, 100);
  assert.throws(() => validatePlan({ tasks: [step('required', [], { optionalResearch: 'Пропустить' })] }, settings()), /optionalResearch/);
});

test('три хода без прогресса меняют стратегию отдельно от ремонта потока и новых диагностических данных', async (t) => {
  const parent = fs.mkdtempSync(path.join(tempRoot, 'lokalai-stage-'));
  const root = path.join(parent, 'project');
  fs.mkdirSync(root);
  const permissions = require('../core/workspace-permissions').createWorkspacePermissions(path.join(parent, 'permissions.json'));
  const workspaceId = permissions.add(root);
  const store = createStore(':memory:');
  t.after(() => { store.close(); fs.rmSync(parent, { force: true, recursive: true }); });
  const convId = store.createConversation();
  permissions.bind(convId, workspaceId);
  permissions.set(workspaceId, { read: true, list: true, create: true, share: true, terminal: true, git: true });
  const task = step('foundation');
  const script = [
    ['fs.list', {}], ['system.which', { program: 'node' }], ['system.which', { program: 'node' }],
    ['web.read', { url: 'https://example.org' }], ['fs.list', {}],
    ['fs.write', { path: 'foundation.txt', content: 'ready' }],
  ];
  let count = 0;
  const service = createProjectOrchestration({
    store, workspacePermissions: permissions, tools: (_, registry) => registry,
    toolMode: name => name === 'web.read' ? 'deny' : 'allow',
    context: () => 131072, providers: () => ({}), reasoningSupport: () => true,
    model: { async local(messages, opts) {
      if (!opts.tools) return { content: JSON.stringify({ tasks: [task] }) };
      const names = opts.tools.map(t => t.function.name);
      assert.ok(names.includes('web.search') && names.includes('terminal.run') && !names.includes('web.read'));
      if (count++ === 0) throw Object.assign(new Error('timeout'), { code: 'LLM_IDLE_TIMEOUT' });
      if (count === 2) return { finishReason: 'reasoning-limit' };
      if (count === 8) {
        assert.equal(opts.thinking, 'off');
        assert.ok(!names.includes('system.which') && !names.includes('fs.list') && !names.includes('fs.read') && !names.includes('fs.search'));
        assert.match(messages.at(-1).content, /"targets":\["foundation.txt"\]/);
      }
      const action = script.shift();
      return action ? { toolCalls: [{ id: 'tool-' + count, name: action[0], arguments: action[1] }] } : { content: 'Готово' };
    } },
  });
  await service.start({ convId, root, workspaceId, goal: 'Создай фундамент приложения', config: settings({ mode: 'autonomous' }), providers: [] });
  const run = await service.resume(convId);
  const current = run.tasks[0];
  assert.equal(run.status, 'done', JSON.stringify([current.diagnostic, current.progressDiagnostics]));
  assert.deepEqual(current.progressDiagnostics.map(r => r.cause), ['model-error', 'reasoning-limit', 'progress', 'progress',
    'repeated', 'unavailable', 'repeated', 'progress', 'progress']);
  assert.deepEqual(current.progressDiagnostics.map(r => r.stagnant), [0, 0, 0, 0, 1, 2, 3, 0, 0]);
  assert.equal(current.progressDiagnostics[5].tools[0].code, 'TOOL_UNAVAILABLE');
  assert.equal(current.progressDiagnostics.at(-1).recovery, 0);
  assert.equal(fs.readFileSync(path.join(root, 'foundation.txt'), 'utf8'), 'ready');
});

test('автономный этап создаёт проект и собирает пакет с реальной зависимостью в одобренном Docker', {
  skip: !process.env.LOKALAI_TEST_DOCKER_IMAGE || !process.env.LOKALAI_TEST_IS_NUMBER,
}, async (t) => {
  const parent = fs.mkdtempSync(path.join(tempRoot, 'lokalai-build-'));
  const root = path.join(parent, 'Приложение');
  fs.mkdirSync(root);
  const permissions = require('../core/workspace-permissions').createWorkspacePermissions(path.join(parent, 'permissions.json'));
  const workspaceId = permissions.add(root);
  const store = createStore(':memory:');
  t.after(() => { store.close(); fs.rmSync(parent, { force: true, recursive: true }); });
  const convId = store.createConversation();
  permissions.bind(convId, workspaceId);
  permissions.set(workspaceId, { read: true, list: true, create: true, terminal: true });
  // Supply is-number@7.0.0 separately. The build container must never download or run host scripts.
  const source = fs.readFileSync(process.env.LOKALAI_TEST_IS_NUMBER);
  assert.equal(require('node:crypto').createHash('sha256').update(source).digest('hex'),
    '04255e482e181687823a95b207802ddd32e746c65dce4c95a5176fc192735960');
  fs.writeFileSync(path.join(root, 'dependency.cjs'), source);
  const files = {
    'package.json': JSON.stringify({ scripts: { build: 'node build.cjs' } }),
    'build.cjs': `const fs = require('node:fs');
      fs.writeFileSync('bundle.cjs', fs.readFileSync('dependency.cjs', 'utf8') + '\\n' + fs.readFileSync('main.js', 'utf8'));
      require('./bundle.cjs');`,
    'main.js': "if (!module.exports('42') || module.exports('abc')) throw Error('dependency'); console.log('bundle verified');",
  };
  const names = Object.keys(files);
  const testCommand = 'lokalai-project ' + process.env.LOKALAI_TEST_DOCKER_IMAGE + ' npm-build dependency.cjs ' + names.join(' ');
  const scope = permissions.scope(workspaceId);
  const safe = require('../core/tools/safe-terminal').safeCommand(testCommand, root, scope);
  assert.ok(safe?.exact);
  scope.rememberCommand(safe.key, 'always');
  const workspace = require('../main/workspace').createWorkspace({
    emit() {}, getWindow: () => assert.fail('Unexpected modal'), policyPath: path.join(parent, 'policy.json'),
  });
  const task = step('build', [], { files: names, artifacts: names, criteria: names.map(path => ({ type: 'changed', path })) });
  const actions = [['fs.list', {}], ['system.which', { program: 'node' }],
    ...names.map(path => ['fs.write', { path, content: files[path] }]), ['terminal.run', { cmd: testCommand }]];
  let builds = 0;
  const service = createProjectOrchestration({
    store, workspacePermissions: permissions, toolMode: workspace.mode,
    tools: (id, registry, signal, scope, unattended) => workspace.turn(id).tools(registry, signal, scope, true, true, unattended),
    context: () => 131072, providers: () => ({}),
    model: { async local(messages, opts) {
      if (!opts.tools) return { content: JSON.stringify({ tasks: [task] }) };
      assert.equal(JSON.parse(messages.find(m => m.role === 'user').content).capabilities.verification, testCommand);
      const action = actions.shift();
      if (action) return { toolCalls: [{ id: 'tool-' + actions.length, name: action[0], arguments: action[1] }] };
      const result = JSON.parse(messages.at(-1).content);
      assert.equal(result.result?.exit, 0, JSON.stringify(result));
      assert.equal(result.result.phase, 'run');
      assert.match(result.result.stdout, /bundle verified/);
      builds++;
      return { content: 'Сборка проверена' };
    } },
  });
  await service.start({ convId, root, workspaceId, goal: 'Создай и собери приложение', config: settings({ mode: 'autonomous', testCommand }), providers: [] });
  const run = await service.resume(convId);
  assert.equal(run.status, 'done', JSON.stringify([run.error, run.tasks[0]?.error, run.tasks[0]?.progressDiagnostics]));
  assert.equal(builds, 1);
  assert.equal(run.integration.commandChecked, true);
  assert.equal(fs.existsSync(path.join(root, 'bundle.cjs')), false);
});

test('сбой создания контейнера отличим от ошибки проекта и зацикливания', async () => {
  const { runIsolatedTest } = require('../core/tools/isolated-test');
  // Node rejects Docker CLI flags without running any user script.
  const result = await runIsolatedTest(process.execPath, 'fixture', Buffer.from(''));
  assert.notEqual(result.exit, 0);
  assert.equal(result.phase, 'create');
  const task = {};
  const guard = require('../core/project-progress-guard').createProgressGuard(task, { limit: 1, recoveries: 0, save() {} });
  guard.next();
  guard.response('tool-calls');
  guard.tool('terminal.run', 'docker-create');
  assert.throws(() => guard.next(), error => {
    assert.equal(error.code, 'PROJECT_NO_PROGRESS');
    assert.match(report(error, 'execution').message, /Docker не создал контейнер/);
    return true;
  });
  assert.equal(task.progressStop.cause, 'docker-create');
});
