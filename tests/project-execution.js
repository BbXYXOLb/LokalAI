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

test('Java version diagnostics, strict and autonomous policies survive restart without changing sharing or deletion', async t => {
  const { parent, sandbox, permissions, convId } = fixture(t);
  const id = newProject(permissions, convId, sandbox);
  const scope = permissions.scope(id);
  const workspace = createWorkspace({ emit() {}, getWindow: () => assert.fail('Unexpected approval'),
    policyPath: path.join(parent, 'policy.json') });
  const tools = workspace.turn(convId).tools(require('../core/tools').buildTools({}, { scope }),
    new AbortController().signal, scope, true, true, false);
  for (const cmd of ['java -version','javac --version']) {
    const reply = await tools.call('terminal.run', { cmd });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    if (process.env.LOKALAI_GRADLE_LIVE === '1') assert.equal(reply.result.exit, 0);
  }
  assert.ok(!scope.permissions().includes('terminal'));
  permissions.setTerminalPolicy(id, 'approved-only');
  assert.equal((await tools.call('terminal.run', { cmd: 'java -version' })).code, 'TERMINAL_SCOPE');
  assert.throws(() => permissions.setTerminalPolicy(id, 'autonomous'));
  const image = 'sha256:' + 'b'.repeat(64);
  permissions.setTerminalPolicy(id, 'autonomous', image, false);
  const restored = createWorkspacePermissions(path.join(parent, 'permissions.json')).scope(id);
  assert.equal(restored.devImage(), image);
  assert.equal(restored.terminalPolicy(), 'autonomous');
  assert.ok(!restored.permissions().some(p => ['delete','share'].includes(p)));
  for (const cmd of ['sudo reboot', 'powershell Remove-Item ..', 'docker run ubuntu', 'cmd.exe /c whoami']) {
    assert.equal((await tools.call('terminal.run', { cmd })).ok, false);
  }
  assert.equal((await tools.call('terminal.run', { cmd: 'node hello.js', cwd: '..' })).ok, false);
  permissions.setTerminalPolicy(id, 'confirm');
  assert.equal(scope.devImage(), null);
});

test('project snapshots exclude credentials and links, proxy cannot target private services', t => {
  const { sandbox, permissions, convId } = fixture(t);
  const scope = permissions.scope(newProject(permissions, convId, sandbox));
  const { sources } = require('../core/tools/dev-sandbox');
  const { destination } = require('../core/tools/dev-transport');
  for (const file of ['.env', 'key.pem', 'secret.json', 'Main.java']) fs.writeFileSync(path.join(scope.root, file), 'data');
  assert.deepEqual(sources(scope).map(([name]) => name), ['Main.java']);
  fs.writeFileSync(path.join(scope.root, 'config.json'), 'password=abcdef');
  assert.throws(() => sources(scope));
  for (const host of ['127.0.0.1:443','registry.npmjs.org:80','registry.npmjs.org.example.com:443','github.com@localhost:443']) assert.equal(destination(host), null);
  assert.equal(destination('registry.npmjs.org:443'), 'registry.npmjs.org');
});

test('real child is non-root, offline and cannot read host credentials or modify host files', {
  skip: !process.env.LOKALAI_DEV_IMAGE,
}, async t => {
  const { sandbox, permissions, convId, parent } = fixture(t);
  const id = newProject(permissions, convId, sandbox);
  const scope = permissions.scope(id);
  permissions.setTerminalPolicy(id, 'autonomous', process.env.LOKALAI_DEV_IMAGE, false);
  fs.writeFileSync(path.join(scope.root, '.env'), 'private');
  fs.writeFileSync(path.join(scope.root, 'probe.js'), `
    const cp = require('child_process');
    cp.execFileSync(process.execPath, ['child.js'], {stdio:'inherit'});
  `);
  fs.writeFileSync(path.join(scope.root, 'child.js'), `
    const fs = require('fs'), assert = require('assert');
    assert.equal(process.getuid(), 65534);
    assert.deepEqual(fs.readdirSync('/sys/class/net'), ['lo']);
    assert.ok(!fs.existsSync('/var/run/docker.sock'));
    assert.ok(!fs.existsSync('.env'));
    assert.ok(!fs.existsSync(${JSON.stringify(scope.root)}));
    assert.ok(!process.env.LOKALAI_DEV_IMAGE);
    assert.throws(() => fs.writeFileSync('/etc/host-change', 'x'));
    fs.writeFileSync('probe.js', 'changed');
    console.log('isolated');
  `);
  const workspace = createWorkspace({ emit() {}, getWindow: () => assert.fail('Unexpected approval'),
    policyPath: path.join(parent, 'policy.json') });
  const tools = workspace.turn(convId).tools(require('../core/tools').buildTools({}, { scope }),
    new AbortController().signal, scope, true, true, true);
  const result = await tools.call('terminal.run', { cmd: 'node probe.js' });
  assert.equal(result.result?.exit, 0, JSON.stringify(result));
  assert.match(result.result.stdout, /isolated/);
  assert.match(fs.readFileSync(path.join(scope.root,'probe.js'),'utf8'), /child_process/);
});

test('Fabric 1.21.1 project with Java 21, real Fabric Loader API, Gradle and JAR', {
  skip: !process.env.LOKALAI_FABRIC,
}, async t => {
  const isolated = process.env.LOKALAI_FABRIC === 'docker';
  const { parent, sandbox, permissions, store, convId } = fixture(t);
  const id = newProject(permissions, convId, sandbox);
  const scope = permissions.scope(id);
  if (isolated) permissions.setTerminalPolicy(id, 'autonomous', process.env.LOKALAI_DEV_IMAGE, true);
  else permissions.set(id, { list: true, read: true, create: true, edit: true, terminal: true, git: true });
  const files = {
    'settings.gradle': "rootProject.name = 'example'",
    'build.gradle': `plugins { id 'java' }
      java { toolchain { languageVersion = JavaLanguageVersion.of(21) } }
      repositories { maven { url = 'https://maven.fabricmc.net/' } }
      dependencies { compileOnly 'net.fabricmc:fabric-loader:0.16.10@jar' }`,
    'src/main/resources/fabric.mod.json': JSON.stringify({ schemaVersion: 1, id: 'example', version: '1.0.0',
      entrypoints: { main: ['demo.Example'] }, depends: { fabricloader: '>=0.16.10', minecraft: '1.21.1', java: '>=21' } }),
    'src/main/java/demo/Example.java': 'package demo; public final class Example implements net.fabricmc.api.ModInitializer { public void onInitialize() { System.out.println("Fabric loaded"); } }',
  };
  const task = stage('implementation', Object.keys(files));
  task.criteria.push({ type: 'compile' }, { type: 'build' });
  if (!isolated) task.criteria.push({ type: 'wrapper' });
  const actions = [['terminal.run', { cmd: 'java -version' }],
    ...Object.entries(files).map(([path,content]) => ['fs.write', { path, content }])];
  const owner = { isDestroyed: () => false, isVisible: () => true };
  const prompts = [];
  const workspace = createWorkspace({ emit() {}, getWindow: () => owner, policyPath: path.join(parent, 'policy.json'),
    dialog: { async showMessageBox(_, options) { prompts.push(options.message); return { response: isolated ? 0 : 1 }; } } });
  const service = createProjectOrchestration({ store, workspacePermissions: permissions, toolMode: workspace.mode,
    confirmProject: workspace.confirm, providers: () => ({}), context: () => 131072,
    tools: (cid, registry, signal, scope, unattended) => workspace.turn(cid).tools(registry, signal, scope, true, true, unattended),
    model: { local(messages, opts) {
      if (!opts.tools) return { content: JSON.stringify({ tasks: [task] }) };
      const last = messages.at(-1);
      if (last.role === 'tool') {
        const response = JSON.parse(last.content);
        assert.equal(response.ok, true, last.content);
        if (response.result.exit !== undefined) { assert.equal(response.result.exit, 0); assert.match(response.result.stdout + response.result.stderr, /21\./); }
      }
      const action = actions.shift();
      return action ? { toolCalls: [{ id: 'action-' + actions.length, name: action[0], arguments: action[1] }] } : { content: 'Проверить сборку' };
    } } });
  assert.equal(fs.readdirSync(scope.root).length, 0);
  await service.start({ convId, root: scope.root, workspaceId: id,
    goal: 'Разработай мод Fabric 1.21.1 на Java 21' + (isolated ? '' : '\n\nАртефакты\nbuild/libs/example.jar'),
    config: settings({ mode: 'autonomous', testCommand: isolated ? '' : 'lokalai-gradle build' }), providers: [] });
  const run = await service.resume(convId);
  assert.equal(run.status, 'done', JSON.stringify([run.integration, run.tasks.map(t => [t.error,t.verificationError,t.blocker]),prompts]));
  if (isolated) assert.deepEqual(run.buildArtifacts, ['build/libs/example.jar']);
  assert.deepEqual(prompts, isolated ? [] : ['build.gradle','build.gradle','build.gradle']);
  const jar = path.join(path.dirname(require('../core/tools/jdk').jdks()[0].java), process.platform === 'win32' ? 'jar.exe' : 'jar');
  const entries = execFileSync(jar, ['tf','build/libs/example.jar'], { cwd: scope.root, encoding: 'utf8' });
  assert.match(entries, /fabric\.mod\.json/);
  assert.match(entries, /demo\/Example\.class/);
});

test('ожидание согласия приостанавливает лимит времени и продолжает этап без перепланирования', async t => {
  const { sandbox, permissions, store, convId, parent } = fixture(t);
  const id = newProject(permissions, convId, sandbox);
  const scope = permissions.scope(id);
  const task = stage('init', ['result.txt'], { goal: 'Запусти диагностику JDK и запиши отчёт' });
  let plans = 0, requests = 0, prompts = 0;
  const workspace = createWorkspace({ emit() {}, getWindow: () => assert.fail('Unexpected tool dialog'), policyPath: path.join(parent, 'policy.json') });
  const service = createProjectOrchestration({ store, workspacePermissions: permissions, toolMode: workspace.mode,
    confirmProject: async () => {
      prompts++;
      const waiting = store.getOrchestration(convId);
      assert.equal(waiting.tasks[0].activity.kind, 'approval');
      assert.ok(waiting.approvalSince);
      await new Promise(resolve => setTimeout(resolve, 1250));
      return { response: 1 };
    }, providers: () => ({}), context: () => 32768,
    tools: (cid, registry, signal, scope, unattended, observe) => workspace.turn(cid, observe).tools(registry, signal, scope, true, true, unattended),
    model: { local(messages, opts) {
      if (!opts.tools) { plans++; return { content: JSON.stringify({ tasks: [task] }) }; }
      requests++;
      if (requests === 1) return { toolCalls: [{ id: 'tool-1', name: 'terminal.run', arguments: { cmd: 'where node' } }] };
      if (requests === 2) {
        assert.equal(JSON.parse(messages.at(-1).content).ok, true);
        return { toolCalls: [{ id: 'tool-2', name: 'fs.write', arguments: { path: 'result.txt', content: 'ok' } }] };
      }
      return { content: 'Готово' };
    } } });
  const run = await service.start({ convId, root: scope.root, workspaceId: id, goal: 'Отчёт',
    config: settings({ mode: 'autonomous' }), providers: [] });
  run.backgroundDeadlineAt = Date.now() + 1000;
  store.saveOrchestration(run);
  const done = await service.resume(convId);
  assert.equal(done.status, 'done', JSON.stringify([done.errors,done.stopReason]));
  assert.deepEqual([plans, prompts, requests, done.tasks[0].attempts, done.errors.length], [1,1,3,1,0]);
});

test('npm and pip dependencies run inside the same disposable container with their child processes', {
  skip: process.env.LOKALAI_FABRIC !== 'docker',
}, async t => {
  const { sandbox, permissions, convId } = fixture(t);
  const id = newProject(permissions, convId, sandbox);
  permissions.setTerminalPolicy(id, 'autonomous', process.env.LOKALAI_DEV_IMAGE, true);
  const scope = permissions.scope(id);
  fs.writeFileSync(path.join(scope.root, 'package.json'), JSON.stringify({ name: 'sample', version: '1.0.0',
    scripts: { test: 'node check.js' }, dependencies: { 'is-number': '7.0.0' } }));
  fs.writeFileSync(path.join(scope.root, 'check.js'), "require('assert')(require('is-number')(42));console.log('npm-child-ok')");
  fs.writeFileSync(path.join(scope.root, 'check.py'), "import six; print('python-ok')");
  const result = await require('../core/tools/dev-sandbox').execute(scope,
    'npm install --no-audit --no-fund && npm test && python -m pip install --user six==1.17.0 && python check.py', '.');
  assert.equal(result.exit, 0, result.stderr.slice(-1000));
  assert.match(result.stdout, /npm-child-ok/);
  assert.match(result.stdout, /python-ok/);
  assert.equal(fs.existsSync(path.join(scope.root, 'node_modules')), false);
});

const diagnosticChain = 'pwd && ls -la && java -version 2>&1 | head -3 && gradle -version 2>&1 | head -8';

test('Docker command parser checks every segment and keeps quoted text literal', () => {
  const { commands } = require('../core/tools/dev-sandbox');
  assert.deepEqual(commands(diagnosticChain).map(pipe => pipe.length), [1,1,2,2]);
  assert.deepEqual(commands("echo 'a && b | c' | head -1")[0][0].argv, ['echo','a && b | c']);
  for (const cmd of ['pwd &&', 'ls || head', 'ls | docker ps', 'ls && sudo reboot', 'ls; pwd',
    'ls > file', 'ls | sh', 'pwd & ls', 'echo $(pwd)', 'echo "broken', 'node -v\nls', 'pwd |', '||']) {
    assert.equal(commands(cmd), null, cmd);
  }
});

test('Docker terminal reopens an existing stage after switching policy and reports actual pipeline output', {
  skip: !process.env.LOKALAI_DEV_IMAGE,
}, async t => {
  const { parent, sandbox, permissions, convId, store } = fixture(t);
  const id = newProject(permissions, convId, sandbox);
  const root = permissions.scope(id).root;
  permissions.set(id, { read:true, list:true, create:true, edit:true, terminal:true });
  permissions.setTerminalPolicy(id, 'approved-only');
  const workspace = createWorkspace({ emit() {}, getWindow: () => assert.fail('Unexpected approval'),
    policyPath: path.join(parent, 'policy.json') });
  const task = stage('diagnose', ['report.txt'], { goal: 'Запусти диагностику и запиши отчёт' });
  const full = process.env.LOKALAI_FABRIC === 'docker';
  const cmd = full ? diagnosticChain : 'pwd && ls -la && node --version 2>&1 | head -1 && echo "two words" | head -1';
  const seen = [];
  let plans = 0, requests = 0;
  const create = manager => createProjectOrchestration({ store, workspacePermissions: manager, toolMode: workspace.mode,
    providers: () => ({}), context: () => 32768,
    changed() { seen.push(require('../core/task-progress').progressSnapshot(store.getOrchestration(convId))); },
    tools: (cid, registry, signal, scope, unattended, observe) =>
      workspace.turn(cid, observe).tools(registry, signal, scope, true, true, unattended),
    model: { local(messages, opts) {
      if (!opts.tools) { plans++; return { content: JSON.stringify({ tasks: [task] }) }; }
      requests++;
      if (requests === 1) {
        const description = opts.tools.find(t => t.function.name === 'terminal.run').function.description;
        assert.match(description, /Linux Docker/);
        assert.doesNotMatch(messages[0].content, /только заранее одобренную/);
        return { toolCalls: [{ id:'diagnose', name:'terminal.run', arguments:{ cmd } }] };
      }
      const response = JSON.parse(messages.at(-1).content);
      assert.equal(response.ok, true, JSON.stringify(response));
      if (requests === 2) {
        assert.equal(response.result.exit, 0, JSON.stringify(response.result));
        const text = response.result.stdout;
        assert.match(text, /^\/tmp\/project\n/);
        if (full) {
          assert.match(text, /version "21/);
          assert.match(text, /Gradle 8\.10\.2/);
        } else assert.match(text, /v24\..*\ntwo words/);
        return { toolCalls: [{ id:'write', name:'fs.write', arguments:{ path:'report.txt', content:text } }] };
      }
      return { content:'Готово' };
    } } });
  const original = await create(permissions).start({ convId, root, workspaceId:id, goal:'Отчёт',
    config:settings({ mode:'autonomous' }), providers:[] });
  const strictTools = workspace.turn(convId).tools(require('../core/tools').buildTools({}, { scope: permissions.scope(id) }),
    new AbortController().signal, permissions.scope(id), true, true, false);
  const denial = await strictTools.call('terminal.run', { cmd });
  assert.equal(denial.code, 'TERMINAL_SCOPE');
  Object.assign(original.tasks[0], { status:'blocked', attempts:1, blocker:denial.blocker, error:denial.error,
    diagnostic:{ code:denial.code }, stageCapabilities:{ terminalPolicy:'approved-only' } });
  original.status = 'blocked';
  store.saveOrchestration(original);
  permissions.setTerminalPolicy(id, 'autonomous', process.env.LOKALAI_DEV_IMAGE, true);
  const restored = createWorkspacePermissions(path.join(parent, 'permissions.json'));
  const service = create(restored);
  const ready = await service.recheck(convId);
  assert.equal(ready.status, 'paused');
  assert.equal(ready.readinessResolved, true);
  assert.equal(ready.tasks[0].blocker, undefined);
  const run = await service.resume(convId);
  assert.equal(run.status, 'done', JSON.stringify([run.errors, run.tasks[0].error, run.integration]));
  assert.equal(run.id, original.id);
  assert.equal(plans, 1);
  assert.equal(requests, 3);
  assert.equal(run.tasks[0].stageCapabilities.terminalPolicy, 'autonomous');
  assert.ok(seen.some(p => p.status === 'running' && p.stages[0]?.activity?.name === 'terminal.run' && !p.stages[0].error));
  assert.equal(seen.at(-1).percent, 100);
  assert.match(fs.readFileSync(path.join(root,'report.txt'),'utf8'), /\/tmp\/project/);
  const failure = await strictTools.call('terminal.run', { cmd:'node -e "process.exit(7)" 2>&1 | head -1 && echo unexpected' });
  assert.equal(failure.result?.exit, 7, JSON.stringify(failure));
  assert.doesNotMatch(failure.result.stdout, /unexpected/);
});

test('structured Docker calls distinguish schema, syntax, policy and denied network before launch', async t => {
  const { parent, sandbox, permissions, convId } = fixture(t);
  const id = newProject(permissions, convId, sandbox);
  permissions.setTerminalPolicy(id, 'autonomous', 'sha256:' + 'c'.repeat(64), false);
  const scope = permissions.scope(id);
  const policyPath = path.join(parent, 'policy.json');
  const registry = require('../core/tools').buildTools({ safety:{ blockedCommandPatterns:['shutdown'] } }, { scope });
  const tools = () => createWorkspace({ emit() {}, getWindow: () => assert.fail('Unexpected approval'), policyPath })
    .turn(convId).tools(registry, new AbortController().signal, scope, true, true, true);
  const api = tools();
  for (const [args, code] of [
    [{ executable:'npm', args:'test' }, 'INVALID_TOOL_ARGUMENTS'],
    [{ executable:'node', args:[42] }, 'INVALID_TOOL_ARGUMENTS'],
    [{ cmd:'node', executable:'node' }, 'INVALID_TOOL_ARGUMENTS'],
    [{ cmd:'node', timeout:0 }, 'INVALID_TOOL_ARGUMENTS'],
    [{ cmd:'pwd; ls' }, 'COMMAND_SYNTAX'],
    [{ executable:'node', args:['shutdown'] }, 'COMMAND_POLICY'],
    [{ executable:'sudo' }, 'COMMAND_POLICY'],
    [{ executable:'pwd', cwd:'..' }, 'COMMAND_POLICY'],
  ]) {
    const reply = await api.call('terminal.run', args);
    assert.equal(reply.code, code, JSON.stringify(reply));
    assert.equal(reply.recoverable, code !== 'COMMAND_POLICY');
    if (reply.recoverable) assert.ok(registry.get('terminal.run').safeCommand(reply.example));
  }
  assert.equal((await api.call('terminal.http', { url:'https://pypi.org/' })).code, 'COMMAND_POLICY');
  permissions.setTerminalPolicy(id, 'autonomous', 'sha256:' + 'c'.repeat(64), true);
  for (const url of ['https://localhost/', 'http://pypi.org/', 'https://pypi.org:1234/', 'https://user@pypi.org/', 'https://pypi.org.attacker.invalid/']) {
    assert.equal((await api.call('terminal.http', { url })).code, 'COMMAND_POLICY', url);
  }
  fs.writeFileSync(policyPath, JSON.stringify({ 'terminal.run':'deny' }));
  assert.equal((await tools().call('terminal.build', { executable:'npm', args:['test'] })).code, 'TOOL_DENIED');
});

test('Docker terminal repairs a nightly.130 stage, executes literal argv, runs a script and reads the real log', {
  skip: !process.env.LOKALAI_DEV_IMAGE,
}, async t => {
  const { parent, sandbox, permissions, convId, store } = fixture(t);
  const id = newProject(permissions, convId, sandbox);
  permissions.setTerminalPolicy(id, 'autonomous', process.env.LOKALAI_DEV_IMAGE, true);
  const scope = permissions.scope(id);
  fs.mkdirSync(path.join(scope.root, 'src'));
  fs.writeFileSync(path.join(scope.root, 'src', 'probe.js'),
    "console.log('log-start', process.getuid(), process.argv[2]); console.log('x'.repeat(70000)); console.log('log-end')");
  const workspace = createWorkspace({ emit() {}, getWindow: () => assert.fail('Unexpected approval'),
    redactSecrets: text => text.replaceAll('fixture-key', '[скрыто]'),
    policyPath:path.join(parent,'policy.json') });
  const task = stage('repair', ['report.txt'], { goal:'Проверить программу и сохранить отчёт' });
  let n = 0, jobId;
  const service = createProjectOrchestration({ store, workspacePermissions:permissions, toolMode:workspace.mode,
    providers:() => ({}), context:() => 32768,
    tools:(cid, registry, signal, scope, unattended, observe) => workspace.turn(cid, observe).tools(registry, signal, scope, true, true, unattended),
    model:{ local(messages, opts) {
      if (!opts.tools) return { content:JSON.stringify({ tasks:[task] }) };
      const call = (name, args) => ({ toolCalls:[{ id:'repair-' + n, name, arguments:args }] });
      if (++n === 1) return call('terminal.run', { executable:'node', args:'--version' });
      const reply = JSON.parse(messages.at(-1).content);
      if (n === 2) {
        assert.match(reply.error, /args/);
        assert.equal(reply.recoverable, true);
        return call('terminal.run', reply.example);
      }
      assert.equal(reply.ok, true, JSON.stringify(reply).slice(0, 400));
      if (n === 3) {
        assert.match(reply.result.stdout, /v\d+\./);
        return call('terminal.script', { cwd:'src', path:'probe.js', args:['a && b | c'], timeout:90000 });
      }
      if (n === 4) {
        jobId = reply.result.jobId;
        assert.ok(jobId);
        return call('terminal.output', { jobId, stream:'stdout', offset:0 });
      }
      if (n === 5) {
        assert.match(reply.result.output, /log-start 65534 a && b \| c/);
        return call('terminal.build', { executable:'node', args:['--check','src/probe.js'] });
      }
      if (n === 6) {
        assert.equal(reply.result.exit, 0);
        return call('fs.write', { path:'report.txt', content:'OK' });
      }
      return { content:'Готово' };
    } } });
  const run = await service.start({ convId, root:scope.root, workspaceId:id, goal:'Отчёт',
    config:settings({ mode:'autonomous' }), providers:[] });
  Object.assign(run.tasks[0], { status:'blocked', attempts:1, progressStop:{ cause:'arguments' }, stageCapabilities:{ dockerGrammar:2 } });
  run.status = 'blocked';
  store.saveOrchestration(run);
  const result = await service.resume(convId);
  assert.equal(result.status, 'done', JSON.stringify([result.errors,result.tasks[0].error,n]));
  assert.equal(n, 7);
  assert.equal(result.tasks[0].attempts, 2);
  assert.ok(result.tasks[0].progressDiagnostics.some(r => r.repair && r.cause === 'arguments'));
  const api = workspace.turn(convId).tools(require('../core/tools').buildTools({}, { scope }),
    new AbortController().signal, scope, true, true, true);
  const late = await api.call('terminal.output', { jobId, stream:'stdout', offset:70024 });
  assert.match(late.result.output, /log-end/);
  const timeout = await api.call('terminal.run', { executable:'node', args:['-e','setTimeout(()=>{}, 20000)'], timeout:500 });
  assert.equal(timeout.code, 'COMMAND_TIMEOUT', JSON.stringify(timeout));
  assert.equal(timeout.result.timeout, true);
  const foreign = workspace.turn('other').tools(require('../core/tools').buildTools({}, { scope }),
    new AbortController().signal, scope, true, true, true);
  assert.equal((await foreign.call('terminal.output', { jobId, stream:'stdout' })).ok, false);
  if (process.env.LOKALAI_FABRIC === 'docker') {
    const get = await api.call('terminal.http', { url:'https://registry.npmjs.org/is-number/7.0.0', cwd:'.', timeout:60000 });
    assert.equal(get.result?.exit, 0, JSON.stringify(get).slice(0,500));
    assert.equal(JSON.parse(get.result.stdout).name, 'is-number');
  }
});

test('события Docker без вывода безопасны при включённом скрытии ключей для всех команд', async t => {
  const { parent, sandbox, permissions, convId } = fixture(t);
  const id = newProject(permissions, convId, sandbox);
  permissions.setTerminalPolicy(id, 'autonomous', 'sha256:' + 'c'.repeat(64), true);
  const scope = permissions.scope(id);
  const events = [];
  const api = createWorkspace({ emit(type, payload) { if (type === 'process:changed') events.push(payload); },
    redactSecrets: value => value.replaceAll('fixture-key', '[скрыто]'), policyPath: path.join(parent, 'policy.json') })
    .turn(convId).tools(require('../core/tools').buildTools({}, { scope }), new AbortController().signal, scope, true, true, true);
  const execute = t.mock.method(require('../core/tools/dev-sandbox'), 'execute', async () => ({ exit:0, stdout:'ok', stderr:'' }));
  for (const [name,args] of Object.entries(require('../core/tools/dev-requests').examples)) {
    const reply = await api.call(name, { ...args, cwd:'.', timeout:60000 });
    assert.equal(reply.result?.exit, 0, JSON.stringify(reply));
  }
  assert.equal(execute.mock.callCount(), 4);
  assert.equal(events.length, 8);
  assert.ok(events.every(e => e.stdout === '' && e.stderr === ''));
  const jobs = require('../core/process-jobs').createProcessJobs(path.join(parent,'logs'));
  await assert.rejects(jobs.capture({ onProcess(){ throw new TypeError('telemetry'); } },
    async () => { throw new Error('original'); }), /original/);
});

test('продолжение старого плана после сбоя Runtime, смена инструмента и защищённый файл этапа', async t => {
  const { sandbox, permissions, convId, store } = fixture(t);
  const id = newProject(permissions, convId, sandbox);
  const root = permissions.scope(id).root;
  const task = stage('work', ['report.txt']);
  let plans = 0, step = 0, helper;
  const service = createProjectOrchestration({ store, workspacePermissions:permissions, providers:()=>({}), context:()=>65536,
    tools(_,registry) {
      registry.get('fs.list').run = () => { throw new TypeError('fixture secret'); };
      return registry;
    },
    model:{ local(messages,opts) {
      if (!opts.tools) { plans++; return {content:JSON.stringify({tasks:[task]})}; }
      const call = (name,args) => ({toolCalls:[{id:'call'+step,name,arguments:args}]});
      if (++step === 1) return call('fs.list',{});
      const reply = JSON.parse(messages.at(-1).content);
      if (step === 2) {
        assert.equal(reply.phase, 'runtime');
        assert.doesNotMatch(reply.error,/fixture secret/);
        assert.ok(!opts.tools.some(s => s.function.name === 'fs.list'));
        return call('fs.write',{path:'tools/fetch.js',content:'unexpected'});
      }
      if (step === 3) {
        assert.equal(reply.phase, 'policy');
        helper = reply.alternatives[0] + 'helper.js';
        return call('fs.write',{path:helper,content:'original'});
      }
      if (step === 4) {
        assert.equal(reply.result.helper,true);
        return call('fs.write',{path:helper,content:'overwrite'});
      }
      if (step === 5) {
        assert.equal(reply.code,'PROJECT_SCOPE');
        return call('fs.write',{path:'report.txt',content:'final'});
      }
      return {content:'Готово'};
    } } });
  const old = await service.start({convId,workspaceId:id,root,goal:'Подготовь отчёт',config:settings({noProgress:1,progressRetries:0}),providers:[]});
  old.status = 'blocked';
  Object.assign(old.tasks[0],{status:'blocked', attempts:2, tokens:2400, stageCapabilities:{dockerGrammar:3},
    diagnostic:{reason:'action-cycle'}, checkpoint:[{type:'read',path:'input.txt',hash:'prior'}],
    progressDiagnostics:[{tools:[{name:'terminal.http',outcome:'error',code:'TOOL_ERROR'}]}]});
  store.saveOrchestration(old);
  const run = await service.resume(convId);
  assert.equal(run.status,'done',JSON.stringify([run.errors,step]));
  const saved = store.getOrchestration(convId).tasks[0];
  assert.equal(plans,1);
  assert.equal(saved.attempts,3);
  assert.equal(saved.tokens,2400);
  assert.equal(saved.checkpoint[0].hash,'prior');
  assert.ok(saved.progressDiagnostics.some(r => r.repair && r.cause === 'permission'));
  assert.ok(saved.progressDiagnostics.some(r => r.request?.skipped.includes('fs.list')));
  assert.equal(saved.progressDiagnostics.find(r=>r.cause==='runtime').stagnant,0);
  assert.deepEqual(saved.artifacts,['report.txt']);
  assert.ok(!fs.existsSync(path.join(root,'tools/fetch.js')));
  assert.equal(fs.readFileSync(path.join(root,helper),'utf8'),'original');
  assert.equal(fs.readFileSync(path.join(root,'report.txt'),'utf8'),'final');
});
