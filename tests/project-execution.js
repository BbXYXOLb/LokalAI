'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { createWorkspacePermissions } = require('../core/workspace-permissions');
const { newProject, legacyFolder, bindLegacy } = require('../main/project-binding');
const { createStore } = require('../core/db');
const { createProjectOrchestration } = require('../main/project-orchestration');
const { createWorkspace } = require('../main/workspace');
const { settings, specification } = require('../core/orchestrator');
const { safeCommand } = require('../core/tools/safe-terminal');

function fixture(t) {
  const parent = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'la-project-'));
  const sandbox = path.join(parent, 'Песочница');
  fs.mkdirSync(sandbox);
  const permissions = createWorkspacePermissions(path.join(parent, 'permissions.json'));
  const store = createStore(path.join(parent, 'history.sqlite'));
  const convId = store.createConversation();
  t.after(() => { store.close(); fs.rmSync(parent, { recursive: true, force: true, maxRetries: 3 }); });
  return { parent, sandbox, permissions, store, convId };
}

const stage = (id, files, extra = {}) => ({ id, title: id, goal: 'Запиши результат', priority: 2, model: 'local',
  dependencies: [], files, artifacts: files, criteria: files.map(path => ({ type: 'changed', path })), ...extra });

test('песочница получает отдельную папку без прав терминала и сети', t => {
  const { sandbox, permissions, convId } = fixture(t);
  const id = newProject(permissions, convId, sandbox);
  const scope = permissions.scope(id);
  assert.equal(permissions.chat(convId).active, id);
  assert.equal(path.dirname(scope.root), sandbox);
  assert.equal(permissions.canShare(convId), false);
  assert.throws(() => scope.check('.', 'terminal'));
  assert.throws(() => scope.check('../other', 'write'));
  assert.equal(safeCommand('git init', scope.root, scope), null);
  assert.throws(() => newProject(permissions, convId, sandbox));
});

test('привязка старого плана не переносит файлы или права и сохраняет этапы', t => {
  const { sandbox, permissions, store, convId } = fixture(t);
  const root = path.join(sandbox, 'Existing');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'App.java'), 'class App {}');
  const file = 'Existing/App.java';
  const task = stage('existing', [file], { status: 'done', baseline: { [file]: null },
    result: { checks: [{ path: file, hash: 'sha' }], changedFiles: [file] }, checkpoint: [{ type: 'write', path: file }] });
  const run = { convId, workspaceKind: 'sandbox', root: sandbox, status: 'blocked', localTokens: 12345,
    specification: specification('Создай проект'), tasks: [task], config: settings() };
  assert.equal(legacyFolder({ ...run, tasks: [task, stage('outside', ['Other/notes.txt'])] }, sandbox), undefined);
  bindLegacy(permissions, store, run, sandbox, root);
  const saved = store.getOrchestration(convId);
  assert.equal(saved.workspaceId, permissions.chat(convId).active);
  assert.equal(saved.localTokens, 12345);
  assert.equal(saved.tasks[0].status, 'done');
  assert.equal(saved.tasks[0].checkpoint[0].path, 'App.java');
  assert.equal(saved.tasks[0].result.checks[0].path, 'App.java');
  assert.deepEqual(permissions.scope(saved.workspaceId).permissions(), ['read', 'list']);
  assert.equal(fs.readFileSync(path.join(root, 'App.java'), 'utf8'), 'class App {}');
});

test('до первого вызова модели этап сборки блокируется при отсутствии проверяющей команды', async t => {
  const { sandbox, permissions, store, convId } = fixture(t);
  const workspaceId = newProject(permissions, convId, sandbox);
  const root = permissions.scope(workspaceId).root;
  const task = stage('base', ['Main.java'], { goal: 'Собери проект и запусти тесты' });
  let execution = 0;
  const service = createProjectOrchestration({ store, workspacePermissions: permissions,
    tools: (_, registry) => registry, context: () => 131072, providers: () => ({}), model: { local(_, opts) {
      if (opts.tools) execution++;
      return { content: JSON.stringify({ tasks: [task] }) };
    } } });
  await service.start({ convId, root, workspaceId, goal: 'Создай проект', config: settings({ mode: 'autonomous' }), providers: [] });
  const run = await service.resume(convId);
  assert.equal(run.status, 'blocked');
  assert.equal(execution, 0);
  assert.equal(run.tasks[0].blocker.code, 'INTEGRATION_TEST_REQUIRED');
  assert.match(run.tasks[0].blocker.reason, /build, test/);
  service.setIntegrationCommand(convId, 'lokalai-gradle build');
  const retry = await service.resume(convId);
  assert.equal(retry.tasks[0].blocker.permission, 'terminal');
  assert.equal(execution, 0);
});

test('реальные Git, Maven Central, Gradle и javac с исправлением ошибки и переходом к следующему этапу', {
  skip: process.env.LOKALAI_GRADLE_LIVE !== '1',
}, async t => {
  const { parent, sandbox, permissions, store, convId } = fixture(t);
  const workspaceId = newProject(permissions, convId, sandbox);
  const scope = permissions.scope(workspaceId);
  const { root } = scope;
  const java = require('../core/tools/jdk').jdks()[0]?.java;
  assert.ok(java, 'Не обнаружен JDK');
  assert.equal(fs.readdirSync(root).length, 0);
  assert.ok(!scope.permissions().includes('terminal'));
  assert.equal(safeCommand('git init --template=/tmp', root, scope), null);
  const permissionsRequested = [];
  const source = 'src/main/java/Main.java';
  const jar = 'build/libs/sample.jar';
  const files = {
    'settings.gradle': "rootProject.name = 'sample'",
    'build.gradle': "plugins { id 'java' }\nrepositories { mavenCentral() }\ndependencies { implementation 'commons-io:commons-io:2.17.0' }",
    [source]: 'import org.apache.commons.io.FileUtils; public class Main { static FileUtils lib; public static void main(String[] args) { System.out.println(BROKEN); } }',
  };
  const first = stage('foundation', Object.keys(files));
  first.criteria.push({ type: 'wrapper' }, { type: 'build' }, { type: 'compile' });
  const second = stage('report', ['report.txt'], { dependencies: [first.id] });
  const owner = { isDestroyed: () => false, isVisible: () => true };
  const confirmations = [];
  const workspace = createWorkspace({ emit() {}, getWindow: () => owner, policyPath: path.join(parent, 'policy.json'),
    dialog: { async showMessageBox(_, options) {
      if (options.title === 'План проекта ожидает разрешения') {
        assert.ok(options.message.includes(root));
        permissionsRequested.push(options.message.split(' · ')[0]);
        return { response: 1 };
      }
      if (options.message === 'terminal.run') {
        assert.ok(options.detail.includes('git init') && options.detail.includes(root));
        return { response: 2 };
      }
      assert.equal(options.message, 'build.gradle');
      assert.ok(options.detail.includes(root) && /lokalai-gradle (build|wrapper)/.test(options.detail));
      confirmations.push(options.message);
      return { response: 1 };
    } } });
  const script = [['system.environment', {}], ['terminal.run', { cmd: 'git init' }], ...Object.entries(files).map(([path, content]) => ['fs.write', { path, content }])];
  let corrected = false;
  const service = createProjectOrchestration({ store, workspacePermissions: permissions, toolMode: workspace.mode, confirmProject: workspace.confirm,
    tools: (id, registry, signal, scope, unattended) => workspace.turn(id).tools(registry, signal, scope, true, true, unattended),
    context: () => 131072, providers: () => ({}), model: { async local(messages, opts) {
      if (!opts.tools) return { content: JSON.stringify({ tasks: [first, second] }) };
      assert.ok(!opts.tools.some(t => t.function.name.startsWith('android.')));
      const input = JSON.parse(messages.find(m => m.role === 'user').content);
      const results = messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
      for (const result of results) assert.equal(result.ok, true, JSON.stringify(result));
      if (results.length && results[0].result.jdks) assert.ok(results[0].result.jdks.some(j => fs.existsSync(j.javac)));
      let action;
      if (input.task.id === 'report') {
        assert.ok(fs.statSync(path.join(root, jar)).size > 0);
        if (!results.length) action = ['fs.write', { path: 'report.txt', content: 'verified' }];
      } else if (input.verificationError) {
        assert.match(input.verificationError, /BROKEN/);
        if (!results.length) {
          corrected = true;
          action = ['fs.edit', { path: source, before: 'BROKEN', after: '42' }];
        }
      } else action = script.shift();
      return action ? { toolCalls: [{ id: 'tool-' + results.length, name: action[0], arguments: action[1] }] } : { content: 'Проверь результат' };
    } } });
  await service.start({ convId, workspaceId, root, workspaceKind: 'sandbox', goal: 'Создай проект Java\n\nАртефакты\n' + jar,
    config: settings({ mode: 'autonomous', testCommand: 'lokalai-gradle build' }), providers: [] });
  const run = await service.resume(convId);
  assert.equal(run.status, 'done', JSON.stringify([run.integration, run.tasks.map(t => [t.error, t.verificationError, t.blocker])]));
  assert.equal(corrected, true);
  assert.equal(run.tasks[0].attempts, 2);
  assert.deepEqual(permissionsRequested, ['Терминал','Git']);
  assert.equal(confirmations.length, 4);
  assert.ok(require('../core/tools/gradle').hasWrapper(scope));
  assert.ok(fs.existsSync(path.join(root, '.git', 'HEAD')));
  assert.equal(fs.readFileSync(path.join(root, 'report.txt'), 'utf8'), 'verified');
  assert.equal(execFileSync(java, ['-cp', jar, 'Main'], { cwd: root, encoding: 'utf8' }).trim(), '42');
});

test('Gradle без компиляции и тестов не подтверждает их выполнение', () => {
  const { checkGradleEvidence } = require('../main/project-orchestration');
  const result = { stdout: '> Task :app:compileJava NO-SOURCE\n> Task :app:test SKIPPED\n> Task :build\n' };
  for (const type of ['compile', 'test', 'launch']) assert.throws(() => checkGradleEvidence(result, [type]), /Gradle/);
  checkGradleEvidence({ stdout: '> Task :app:compileKotlin\n> Task :app:test\n> Task :build\n' }, ['compile','build','test']);
});

test('этап читает большой Unicode-файл страницами и оставляет место для ответа', async t => {
  const { sandbox, permissions, store, convId } = fixture(t);
  const workspaceId = newProject(permissions, convId, sandbox);
  const root = permissions.scope(workspaceId).root;
  const text = Array.from({ length: 3000 }, (_, i) => i + '📁 "пример"\n').join('');
  fs.writeFileSync(path.join(root, 'input.txt'), text);
  const task = stage('read', ['report.txt']);
  const pages = [];
  let page = 1;
  let wrote = false;
  const service = createProjectOrchestration({ store, workspacePermissions: permissions,
    tools: (_, registry) => registry, context: () => 32768, providers: () => ({}), model: { local(messages, opts) {
      if (!opts.tools) return { content: JSON.stringify({ tasks: [task] }) };
      assert.ok(opts.contextBudget <= 32768 && opts.maxTokens <= opts.contextBudget);
      const last = messages.at(-1);
      if (last.role === 'tool' && !wrote) {
        const { result } = JSON.parse(last.content);
        assert.equal(result.page, page);
        pages.push(result.content);
        page = result.nextPage;
      }
      if (wrote) return { content: 'Готово' };
      wrote = !page;
      return { toolCalls: [{ id: 'tool-' + pages.length, name: page ? 'fs.read' : 'fs.write',
        arguments: page ? { path: 'input.txt', page } : { path: 'report.txt', content: 'ok' } }] };
    } } });
  await service.start({ convId, root, workspaceId, goal: 'Запиши отчёт', config: settings({ mode: 'autonomous', context: 65536, output: 8192, steps: 50 }), providers: [] });
  const run = await service.resume(convId);
  assert.equal(run.status, 'done', JSON.stringify(run.tasks[0]?.diagnostic));
  assert.ok(pages.length > 1);
  assert.equal(pages.join('') === text, true);
});

test('отказ терминала и недоступный каталог JDK позволяют перейти к system.environment без повторного запуска этапа', async t => {
  const { parent, sandbox, permissions, store, convId } = fixture(t);
  const workspaceId = newProject(permissions, convId, sandbox);
  const scope = permissions.scope(workspaceId);
  const root = scope.root;
  const task = stage('inspect', ['tools.txt'], { goal: 'Проверь установленный JDK и запиши отчёт' });
  const owner = { isDestroyed: () => false, isVisible: () => true };
  const prompts = [];
  const workspace = createWorkspace({ emit() {}, getWindow: () => owner, policyPath: path.join(parent, 'policy.json'),
    dialog: { async showMessageBox(_, options) { prompts.push(options.message); return { response: 0 }; } } });
  const calls = [
    ['terminal.run', { cmd: 'where java' }],
    ['fs.list', { path: 'C:\\Program Files\\Eclipse Adoptium' }],
    ['system.environment', {}],
    ['fs.write', { path: 'tools.txt', content: 'Checked via system.environment' }],
  ];
  const responses = [];
  const service = createProjectOrchestration({ store, workspacePermissions: permissions, toolMode: workspace.mode,
    confirmProject: workspace.confirm, context: () => 32768, providers: () => ({}),
    tools: (id, registry, signal, scope, unattended) => workspace.turn(id).tools(registry, signal, scope, true, true, unattended),
    model: { local(messages, opts) {
      if (!opts.tools) return { content: JSON.stringify({ tasks: [task] }) };
      if (messages.at(-1).role === 'tool') responses.push(JSON.parse(messages.at(-1).content));
      const next = calls.shift();
      return next ? { toolCalls: [{ id: 'tool-' + calls.length, name: next[0], arguments: next[1] }] } : { content: 'Готово' };
    } } });
  await service.start({ convId, workspaceId, root, goal: 'Подготовь отчёт', config: settings({ mode: 'autonomous' }), providers: [] });
  const run = await service.resume(convId);
  assert.equal(run.status, 'done', JSON.stringify([run.tasks[0].error, responses.map(r => r.code)]));
  assert.equal(run.tasks[0].attempts, 1);
  assert.equal(prompts.length, 1);
  assert.equal(responses[0].code, 'APPROVAL_DENIED');
  assert.equal(responses[1].code, 'PROJECT_SCOPE');
  assert.ok(responses[1].alternatives.includes('system.environment'));
  assert.ok(Array.isArray(responses[2].result.jdks));
  assert.throws(() => scope.check('.', 'terminal'));
  assert.throws(() => scope.check(parent, 'list'));
});

test('смена привязки и строгая политика не позволяют выдать право терминала', async t => {
  const { requestAccess } = require('../main/project-permissions');
  const { sandbox, permissions, convId } = fixture(t);
  const workspaceId = newProject(permissions, convId, sandbox);
  const scope = permissions.scope(workspaceId);
  const run = { workspaceId, root: scope.root, convId };
  permissions.setTerminalPolicy(workspaceId, 'approved-only');
  const denied = await requestAccess(permissions, run, '.', 'terminal', 'where java', null, () => assert.fail('Unexpected prompt'));
  assert.equal(denied.code, 'APPROVAL_REQUIRED');
  permissions.setTerminalPolicy(workspaceId, 'confirm');
  await assert.rejects(requestAccess(permissions, run, '.', 'terminal', 'where java', null, async () => {
    permissions.bind(convId, null);
    return { response: 2 };
  }), /Привязка/);
  assert.throws(() => scope.check('.', 'terminal'));
});
