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
  permissions.set(workspaceId, { read: true, list: true, create: true, edit: true, terminal: true, git: true });
  assert.equal(safeCommand('git init --template=/tmp', root, scope), null);
  scope.rememberCommand(safeCommand('git init', root, scope).key, 'always');
  const source = 'src/main/java/Main.java';
  const jar = 'build/libs/sample.jar';
  const files = {
    'settings.gradle': "rootProject.name = 'sample'",
    'build.gradle': "plugins { id 'java' }\nrepositories { mavenCentral() }\ndependencies { implementation 'commons-io:commons-io:2.17.0' }",
    [source]: 'import org.apache.commons.io.FileUtils; public class Main { static FileUtils lib; public static void main(String[] args) { System.out.println(BROKEN); } }',
  };
  const first = stage('foundation', Object.keys(files));
  first.criteria.push({ type: 'build' }, { type: 'compile' });
  const second = stage('report', ['report.txt'], { dependencies: [first.id] });
  const owner = { isDestroyed: () => false, isVisible: () => true };
  const confirmations = [];
  const workspace = createWorkspace({ emit() {}, getWindow: () => owner, policyPath: path.join(parent, 'policy.json'),
    dialog: { async showMessageBox(_, options) {
      assert.equal(options.message, 'build.gradle');
      assert.ok(options.detail.includes(root) && options.detail.includes('lokalai-gradle build'));
      confirmations.push(options.message);
      return { response: 1 };
    } } });
  const script = [['terminal.run', { cmd: 'git init' }], ...Object.entries(files).map(([path, content]) => ['fs.write', { path, content }])];
  let corrected = false;
  const service = createProjectOrchestration({ store, workspacePermissions: permissions, toolMode: workspace.mode,
    tools: (id, registry, signal, scope, unattended) => workspace.turn(id).tools(registry, signal, scope, true, true, unattended),
    context: () => 131072, providers: () => ({}), model: { async local(messages, opts) {
      if (!opts.tools) return { content: JSON.stringify({ tasks: [first, second] }) };
      assert.ok(!opts.tools.some(t => t.function.name.startsWith('android.')));
      const input = JSON.parse(messages.find(m => m.role === 'user').content);
      const results = messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
      for (const result of results) assert.equal(result.ok, true, JSON.stringify(result));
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
  assert.equal(confirmations.length, 3);
  assert.ok(fs.existsSync(path.join(root, '.git', 'HEAD')));
  assert.equal(fs.readFileSync(path.join(root, 'report.txt'), 'utf8'), 'verified');
  assert.equal(execFileSync(path.join(process.env.JAVA_HOME, 'bin', 'java'), ['-cp', path.join(root, jar), 'Main'], { encoding: 'utf8' }).trim(), '42');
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
