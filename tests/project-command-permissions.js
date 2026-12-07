'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { safeCommand } = require('../core/tools/safe-terminal');
const { createWorkspacePermissions } = require('../core/workspace-permissions');
const { createRegistry } = require('../core/tools/registry');
const { buildTools } = require('../core/tools');
const { createWorkspace } = require('../main/workspace');

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'lokalai-terminal-'));
  t.after(() => fs.rmSync(temp, { force: true, recursive: true }));
  const root = path.join(temp, 'Рабочий проект');
  const nested = path.join(root, 'src');
  fs.mkdirSync(nested, { recursive: true });
  const file = path.join(nested, 'example.js');
  fs.writeFileSync(file, 'export const value = 5;');
  const state = path.join(temp, 'permissions.json');
  const manager = createWorkspacePermissions(state);
  const id = manager.add(root);
  manager.set(id, { read: true, list: true, terminal: true });
  return { temp, root, nested, file, state, manager, id, scope: manager.scope(id) };
}

test('Windows findstr: validates arguments, wildcard expansion, permissions and command composition', (t) => {
  const { root, file, manager, id, scope } = fixture(t);
  const command = 'findstr /s /n /i /c:"const value" "src\\*.js"';
  const safe = safeCommand(command, '.', scope, 'win32');
  assert.equal(safe.cwd, root);
  assert.deepEqual(safe.findstr, { files: [file], pattern: 'const value', ignoreCase: true, numbers: true });
  assert.match(require('../core/tools/safe-terminal').runLiteralSearch(safe.findstr, scope, 1024).stdout, /^1:export const value/);
  for (const unsafe of [
    command + ' && del src\\example.js', command + ' | curl example.com', command + ' > out.txt',
    command + ' & dir', command + '\nwhoami', 'findstr /g:keys.txt query src/example.js',
    'findstr /f:inputs.txt query src/example.js', 'findstr foo.* src/example.js',
    'findstr foo ..\\outside.js', 'findstr foo C:\\outside.js', 'findstr foo %PATH%',
    'findstr foo $(whoami)', 'findstr foo "src/example.js', 'python script.py',
    'npm run build', 'npm test', 'pytest', 'ffmpeg -i https://example.com/a.mp4 out.mp4',
    'git push', 'git clean -fd', 'git -c core.fsmonitor=evil ls-files --cached',
  ]) assert.equal(safeCommand(unsafe, '.', scope, 'win32'), null, unsafe);
  assert.equal(safeCommand(command, '..', scope, 'win32'), null);
  const external = path.join(path.dirname(root), 'external');
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, 'secret.js'), 'secret');
  fs.symlinkSync(external, path.join(root, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(safeCommand('findstr /c:secret outside/secret.js', '.', scope, 'win32'), null);
  manager.set(id, { terminal: true, list: true });
  assert.equal(safeCommand(command, '.', scope, 'win32'), null);
});

test('project operation approvals are isolated, persisted and revocable', (t) => {
  const { temp, state, manager, id, scope } = fixture(t);
  const key = safeCommand('findstr /c:value src/example.js', '.', scope, 'win32').key;
  const otherKey = safeCommand('findstr /c:const src/example.js', '.', scope, 'win32').key;
  assert.equal(scope.commandAllowed(key), false);
  scope.rememberCommand(key, 'once');
  assert.equal(scope.commandAllowed(key), false);
  scope.rememberCommand(key, 'session');
  assert.equal(manager.scope(id).commandAllowed(key), true);
  assert.equal(createWorkspacePermissions(state).scope(id).commandAllowed(key), false);
  scope.rememberCommand(key, 'always');
  assert.equal(createWorkspacePermissions(state).scope(id).commandAllowed(key), true);
  assert.equal(scope.commandAllowed(otherKey), false);
  const other = path.join(temp, 'other');
  fs.mkdirSync(other);
  const otherId = manager.add(other);
  manager.set(otherId, { terminal: true });
  assert.equal(manager.scope(otherId).commandAllowed(key), false);
  manager.trustCommands(id, true);
  assert.equal(createWorkspacePermissions(state).scope(id).commandAllowed(otherKey), true);
  manager.trustCommands(id, false);
  assert.equal(scope.commandAllowed(key), false);
  assert.equal(createWorkspacePermissions(state).scope(id).commandAllowed(key), false);
});

test('workspace approvals skip only verified commands, even with full automation', async (t) => {
  const { temp, manager, id, scope } = fixture(t);
  const policyPath = path.join(temp, 'tool-policy.json');
  fs.writeFileSync(policyPath, JSON.stringify({ '$automatic': true }));
  const real = buildTools({}, { scope });
  const cmd = 'findstr /c:value src/example.js';
  const modals = [];
  const executions = [];
  let answer = 0;
  // Classify Windows commands while running this test on Linux. No raw commands run.
  const registry = createRegistry().addMany(real.list().map((tool) => ({
    ...tool,
    ...(tool.name === 'terminal.run' ? { safeCommand: (args) => safeCommand(args.cmd, args.cwd, scope, 'win32') } : {}),
    run(args, context) { executions.push({ name: tool.name, args, context }); return { exit: 0 }; },
  })));
  const owner = { isVisible: () => true, isDestroyed: () => false };
  const workspace = createWorkspace({
    emit() {}, getRegistry: () => registry, policyPath,
    getWindow: () => owner,
    dialog: { async showMessageBox(_, options) { modals.push(options); return { response: answer }; } },
  });
  const tools = workspace.turn(1).tools(registry, new AbortController().signal, scope, true);
  assert.equal((await tools.call('terminal.run', { cmd })).ok, false);
  assert.equal(modals[0].buttons.length, 4);
  answer = 2;
  assert.equal((await tools.call('terminal.run', { cmd })).ok, true);
  assert.equal((await tools.call('terminal.run', { cmd })).ok, true);
  assert.equal(modals.length, 2);
  assert.ok(executions.every(({ context }) => context.safeOnly));
  manager.trustCommands(id, true);
  const changed = cmd.replace('value', 'export');
  assert.equal((await tools.call('terminal.run', { cmd: changed })).ok, true);
  assert.equal(modals.length, 2);
  answer = 0;
  for (const unsafe of ['findstr /c:value src/example.js && del src/example.js', 'npm run build', 'curl https://example.com']) {
    assert.equal((await tools.call('terminal.run', { cmd: unsafe })).ok, false);
    assert.equal(modals.at(-1).buttons.length, 2);
  }
  assert.equal((await tools.call('fs.delete', { path: 'src/example.js' })).ok, false);
  assert.equal(modals.at(-1).message, 'fs.delete');
  fs.writeFileSync(policyPath, JSON.stringify({ '$automatic': true, 'terminal.run': 'deny' }));
  const deniedWorkspace = createWorkspace({ emit() {}, getRegistry: () => registry, policyPath });
  const denied = await deniedWorkspace.turn(1).tools(registry, new AbortController().signal, scope, true)
    .call('terminal.run', { cmd });
  assert.equal(denied.ok, false);
  assert.equal(executions.length, 3);
});

test('safe terminal execution handles project paths and rejects replay for changed commands', {
  skip: process.platform !== 'win32' && !fs.existsSync('/usr/bin/grep'),
}, async (t) => {
  const { scope } = fixture(t);
  const registry = buildTools({}, { scope });
  const cmd = process.platform === 'win32' ? 'findstr /c:value src/example.js' : 'grep -F value src/example.js';
  const safe = registry.get('terminal.run').safeCommand({ cmd });
  assert.ok(safe);
  const result = await registry.call('terminal.run', { cmd }, { safeOnly: safe.key });
  assert.equal(result.ok, true);
  assert.match(result.result.stdout, /value = 5/);
  const changed = await registry.call('terminal.run', { cmd: cmd + ' | cat' }, { safeOnly: safe.key });
  assert.equal(changed.ok, false);
  assert.match(changed.error, /после подтверждения/);
});

test('Git uses an approved executable and rejects external repo configuration', {
  skip: process.platform === 'win32' || !fs.existsSync('/usr/bin/git'),
}, async (t) => {
  const { execFileSync } = require('node:child_process');
  const { root, manager, id, scope } = fixture(t);
  manager.set(id, { read: true, list: true, terminal: true, git: true });
  const cleanGit = { env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))) };
  execFileSync('/usr/bin/git', ['init', '-q', root], cleanGit);
  execFileSync('/usr/bin/git', ['-C', root, 'add', '--', 'src/example.js'], cleanGit);
  const registry = buildTools({}, { scope });
  const cmd = 'git ls-files --cached';
  const safe = registry.get('terminal.run').safeCommand({ cmd });
  assert.ok(safe);
  const result = await registry.call('terminal.run', { cmd }, { safeOnly: safe.key });
  assert.match(result.result.stdout, /src\/example.js/);
  execFileSync('/usr/bin/git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'fixture'], cleanGit);
  for (const [command, expected] of [['git rev-parse HEAD', /^[a-f0-9]{40}/], ['git branch --list', /\S/],
    ['git symbolic-ref --short HEAD', /\S/]]) {
    const checked = registry.get('terminal.run').safeCommand({ cmd: command });
    assert.ok(checked?.diagnostic, command);
    assert.match((await registry.call('terminal.run', { cmd: command }, { safeOnly: checked.key })).result.stdout, expected);
  }
  fs.appendFileSync(path.join(root, '.git', 'config'), '\n[include]\npath = ../other.cfg\n');
  assert.equal(registry.get('terminal.run').safeCommand({ cmd }), null);
});

test('autonomous project replaces a Python edit with fs.edit and uses a persisted syntax check', async (t) => {
  const { temp, file, state, manager, id, scope } = fixture(t);
  manager.set(id, { read: true, edit: true, terminal: true });
  manager.setTerminalPolicy(id, 'approved-only');
  fs.writeFileSync(file, '\uFEFF// Пример\r\nthrow new Error("syntax check must not execute this");\r\n');
  const cmd = 'node --check src/example.js';
  const safe = safeCommand(cmd, '.', scope);
  assert.ok(safe);
  scope.rememberCommand(safe.key, 'always');

  const reopened = createWorkspacePermissions(state).scope(id);
  assert.equal(reopened.terminalPolicy(), 'approved-only');
  const registry = buildTools({}, { scope: reopened });
  const policyPath = path.join(temp, 'tool-policy.json');
  fs.writeFileSync(policyPath, JSON.stringify({ '$automatic': true }));
  let modals = 0;
  const owner = { isVisible: () => true, isDestroyed: () => false };
  const workspace = createWorkspace({
    emit() {}, getRegistry: () => registry, policyPath,
    getWindow: () => owner,
    dialog: { async showMessageBox() { modals++; return { response: 0 }; } },
  });
  const tools = workspace.turn(1).tools(registry, new AbortController().signal, reopened, true);
  for (const unsafe of ['python.exe -c "print(1)"', 'npm test', 'node --check src/example.js --require local.js',
    'node --check src/example.js > out.txt', 'node -e "process.exit(0)"']) {
    assert.equal((await tools.call('terminal.run', { cmd: unsafe })).code, 'TERMINAL_SCOPE', unsafe);
  }
  assert.equal((await tools.call('terminal.run', { cmd, cwd: '..' })).code, 'TERMINAL_SCOPE');
  const edit = { path: file, before: '// Пример', after: '// Изменено' };
  assert.equal((await tools.call('fs.edit', edit)).ok, true);
  assert.equal(fs.readFileSync(file, 'utf8'),
    '\uFEFF// Изменено\r\nthrow new Error("syntax check must not execute this");\r\n');
  assert.equal((await tools.call('fs.edit', edit)).ok, false);
  assert.equal((await tools.call('fs.edit', { ...edit, before: 'e' })).ok, false);
  const external = path.join(temp, 'outside.js');
  fs.writeFileSync(external, '// Пример');
  assert.equal((await tools.call('fs.edit', { ...edit, path: external })).ok, false);
  const hardlink = path.join(path.dirname(file), 'hardlink.js');
  fs.linkSync(external, hardlink);
  assert.equal((await tools.call('fs.edit', { ...edit, path: hardlink })).ok, false);
  assert.equal(fs.readFileSync(external, 'utf8'), '// Пример');
  assert.equal((await tools.call('terminal.run', { cmd })).result.exit, 0);
  assert.equal((await tools.call('fs.edit', { ...edit, before: 'throw new Error', after: 'const =' })).ok, true);
  assert.notEqual((await tools.call('terminal.run', { cmd })).result.exit, 0);
  assert.equal(modals, 0);
  manager.set(id, { read: true, terminal: true });
  assert.equal((await registry.call('fs.edit', { ...edit, before: '// Изменено' })).ok, false);
});

test('nightly test runs preapproved source in a networkless, read-only Docker container', {
  skip: !process.env.LOKALAI_TEST_DOCKER_IMAGE,
}, async (t) => {
  const { root, scope, manager, id, temp } = fixture(t);
  const localSource = path.join(root, 'nightly.test.cjs');
  fs.writeFileSync(localSource, `
    const { test } = require('node:test');
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const os = require('node:os');
    test('isolation', () => {
      assert.equal(process.getuid(), 65534);
      assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
      assert.throws(() => fs.writeFileSync('/lokalai-probe', 'x'), { code: 'EROFS' });
      assert.equal(fs.existsSync('/var/run/docker.sock'), false);
      assert.equal(fs.existsSync(${JSON.stringify(localSource)}), false);
    });
  `);
  const registry = buildTools({}, { scope });
  manager.setTerminalPolicy(id, 'approved-only');
  const cmd = 'lokalai-test ' + process.env.LOKALAI_TEST_DOCKER_IMAGE + ' nightly.test.cjs';
  const safe = registry.get('terminal.run').safeCommand({ cmd });
  assert.ok(safe);
  assert.equal(registry.get('terminal.run').safeCommand({ cmd: cmd + ' --network host' }), null);
  assert.equal(registry.get('terminal.run').safeCommand({ cmd, cwd: '..' }), null);
  const workspace = createWorkspace({ emit() {}, getWindow: () => { throw new Error('Unexpected modal'); },
    getRegistry: () => registry, policyPath: path.join(temp, 'tool-policy.json') });
  const tools = workspace.turn(1).tools(registry, new AbortController().signal, scope, true, true);
  assert.equal((await tools.call('terminal.run', { cmd })).code, 'TERMINAL_SCOPE');
  scope.rememberCommand(safe.key, 'always');
  const result = await tools.call('terminal.run', { cmd });
  assert.equal(result.result?.exit, 0, JSON.stringify(result));
  assert.match(result.result.stdout, /(?:ok 1 -|✔) isolation/);
  fs.appendFileSync(localSource, '\ntest("fails", () => assert.fail("expected"));');
  const failed = await tools.call('terminal.run', { cmd });
  assert.equal(failed.result?.exit, 1, JSON.stringify(failed));
});

test('one-time file consent stays with its own call across overlapping requests', async (t) => {
  const { root, manager, id, scope } = fixture(t);
  fs.writeFileSync(path.join(root, 'a.txt'), 'a');
  fs.writeFileSync(path.join(root, 'b.txt'), 'b');
  manager.set(id, {});
  const entered = Promise.withResolvers();
  const continueA = Promise.withResolvers();
  const registry = createRegistry().register({
    name: 'fs.read',
    async run({ file, delayed }) {
      scope.check(file, 'read');
      if (delayed) {
        entered.resolve();
        await continueA.promise;
      }
      return fs.readFileSync(scope.check(file, 'read'), 'utf8');
    },
  });
  const a = scope.run(() => registry.call('fs.read', { file: 'a.txt', delayed: true }), () => 'once');
  await entered.promise;
  assert.equal((await registry.call('fs.read', { file: 'a.txt' })).code, 'ACCESS_DENIED');
  assert.equal((await scope.run(() => registry.call('fs.read', { file: 'b.txt' }), () => 'once')).result, 'b');
  continueA.resolve();
  assert.equal((await a).result, 'a');
});

test('unattended project never asks for approval even when its global automation is disabled', async (t) => {
  const { scope, temp, manager, id, file } = fixture(t);
  manager.set(id, { read: true, edit: true, terminal: true });
  const registry = buildTools({}, { scope });
  const workspace = createWorkspace({
    emit() {}, getRegistry: () => registry, policyPath: path.join(temp, 'tool-policy.json'),
    getWindow: () => assert.fail('Unexpected approval'),
  });
  const tools = workspace.turn(1).tools(registry, new AbortController().signal, scope, true, true, true);
  assert.equal((await tools.call('terminal.run', { cmd: 'npm test' })).code, 'APPROVAL_REQUIRED');
  assert.equal((await tools.call('fs.write', { path: file, content: 'updated' })).ok, true);
  assert.equal((await tools.call('fs.write', { path: 'not-approved.txt', content: 'not written' })).code, 'APPROVAL_REQUIRED');
});

test('preapproved Python unittest runs without host files in a real container', {
  skip: !process.env.LOKALAI_TEST_PYTHON_IMAGE,
}, async (t) => {
  const { root, scope } = fixture(t);
  const registry = buildTools({}, { scope });
  const file = path.join(root, 'test_app.py');
  fs.writeFileSync(file, [
    'import os, unittest',
    'class Example(unittest.TestCase):',
    '    def test_namespace(self):',
    '        self.assertEqual(os.getuid(), 65534)',
    '        self.assertFalse(os.path.exists(' + JSON.stringify(file) + '))',
    'unittest.main()',
  ].join('\n'));
  const cmd = 'lokalai-test ' + process.env.LOKALAI_TEST_PYTHON_IMAGE + ' test_app.py';
  const safe = registry.get('terminal.run').safeCommand({ cmd });
  assert.equal(safe?.isolatedTest.runner, 'python');
  const result = await registry.call('terminal.run', { cmd }, { safeOnly: safe.key });
  assert.equal(result.result?.exit, 0, JSON.stringify(result));
  assert.match(result.result.stderr, /Ran 1 test/);
});

test('compiler checks and diagnostic sequences are noninteractive and never execute PATH programs', async (t) => {
  const { root, state, temp, manager, id, scope } = fixture(t);
  const old = process.env.PATH;
  const secret = 'fixture-secret-must-not-leak';
  process.env.LOKALAI_FIXTURE_TOKEN = secret;
  process.env.PATH = root + path.delimiter + old;
  t.after(() => { process.env.PATH = old; delete process.env.LOKALAI_FIXTURE_TOKEN; });
  const suffix = process.platform === 'win32' ? '.exe' : '';
  for (const name of ['g++', 'cl', 'gcc']) fs.writeFileSync(path.join(root, name + suffix), 'this is intentionally not an executable format', { mode: 0o700 });
  const registry = buildTools({}, { scope });
  const workspace = createWorkspace({ emit() {}, getRegistry: () => registry,
    getWindow: () => assert.fail('Unexpected modal'), policyPath: path.join(temp, 'tool-policy.json') });
  const tools = workspace.turn(1).tools(registry, new AbortController().signal, scope, true, true, true);
  const cmd = 'where g++ & where cl & where gcc';
  const diagnostics = await tools.call('terminal.run', { cmd });
  assert.equal(diagnostics.ok, true);
  assert.equal(diagnostics.result.exit, 0);
  for (const name of ['g++', 'cl', 'gcc']) assert.ok(diagnostics.result.stdout.includes(path.join(root, name + suffix)));
  assert.equal((await tools.call('system.which', { program: 'cl' })).result.locations[0], path.join(root, 'cl' + suffix));
  const trace = (await tools.call('system.environment', {})).result;
  assert.equal(trace.compilers.gcc, true);
  assert.ok(!JSON.stringify(trace).includes(secret));
  assert.ok(!JSON.stringify(trace).includes(root));
  const version = (await tools.call('system.version', { program: 'gcc' })).result;
  assert.ok(!String(version.version).includes('intentionally'));
  assert.equal((await tools.call('terminal.run', { cmd: 'where missing-fixture-executable && where gcc' })).result.stdout, '');
  for (const bad of [cmd + ' & dir', 'where cl || echo x', 'where cl > output', 'where cl & gcc -o x x.c', 'where cl & npm test']) {
    assert.equal((await tools.call('terminal.run', { cmd: bad })).code, 'APPROVAL_REQUIRED');
  }
  manager.setDiagnostics(id, false);
  assert.equal(createWorkspacePermissions(state).scope(id).diagnosticsAllowed(), false);
  assert.equal((await tools.call('system.which', { program: 'gcc' })).ok, false);
  assert.equal((await tools.call('terminal.run', { cmd })).ok, false);
});

test('preapproved project tests and builds use a writable container snapshot without host changes', {
  skip: !process.env.LOKALAI_TEST_DOCKER_IMAGE,
}, async (t) => {
  const { root, scope, temp, manager, id, state } = fixture(t);
  manager.set(id, { read: true, list: true, terminal: true, edit: true });
  const registry = buildTools({}, { scope });
  const image = process.env.LOKALAI_TEST_DOCKER_IMAGE;
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { build: 'node build.cjs' } }));
  fs.writeFileSync(path.join(root, 'test.cjs'), `
    require('node:test')('actual test', () => {
      const assert = require('node:assert/strict');
      assert.equal(require('node:fs').existsSync(${JSON.stringify(root)}), false);
      assert.deepEqual(Object.keys(require('node:os').networkInterfaces()), ['lo']);
    });
  `);
  fs.writeFileSync(path.join(root, 'build.cjs'), "throw new Error('unfinished build')");
  manager.trustCommands(id, true);
  const commands = [
    'lokalai-project ' + image + ' node-test test.cjs',
    'lokalai-project ' + image + ' npm-build package.json build.cjs',
  ];
  const workspace = createWorkspace({ emit() {}, getRegistry: () => registry,
    getWindow: () => assert.fail('Unexpected modal'), policyPath: path.join(temp, 'tool-policy.json') });
  let tools = workspace.turn(1).tools(registry, new AbortController().signal, scope, true, true, true);
  for (const cmd of commands) {
    const safe = registry.get('terminal.run').safeCommand({ cmd });
    assert.ok(safe?.exact);
    assert.equal((await tools.call('terminal.run', { cmd })).code, 'APPROVAL_REQUIRED');
    scope.rememberCommand(safe.key, 'always');
  }
  const reloaded = createWorkspacePermissions(state).scope(id);
  const reopened = buildTools({}, { scope: reloaded });
  tools = workspace.turn(1).tools(reopened, new AbortController().signal, reloaded, true, true, true);
  const { createAgent } = require('../core/agent');
  const actualBuild = "require('node:fs').writeFileSync('bundle.js', 'built'); console.log('build complete')";
  const script = [
    ['system.which', { program: 'node' }],
    ['fs.edit', { path: 'build.cjs', before: "throw new Error('unfinished build')", after: actualBuild }],
    ['terminal.run', { cmd: commands[0] }],
    ['terminal.run', { cmd: commands[1] }],
  ];
  let step = 0;
  const agent = createAgent({ tools, llm: { async chatComplete(messages) {
    if (step) {
      const result = JSON.parse(messages.at(-1).content);
      assert.equal(result.ok, true, JSON.stringify(result));
      if (step === 3 || step === 4) {
        assert.equal(result.result.exit, 0, JSON.stringify(result));
        assert.match(result.result.stdout, step === 3 ? /actual test/ : /build complete/);
      }
    }
    const call = script[step++];
    return call ? { toolCalls: [{ id: 'tool-' + step, name: call[0], arguments: call[1] }] } : { content: 'Проверено' };
  } } });
  assert.equal((await agent.run({ prompt: 'Исправь и собери приложение' })).reason, 'done');
  assert.equal(fs.readFileSync(path.join(root, 'build.cjs'), 'utf8'), actualBuild);
  assert.equal(fs.existsSync(path.join(root, 'bundle.js')), false);
  assert.equal((await tools.call('terminal.run', { cmd: commands[1] + ' src/example.js' })).code, 'APPROVAL_REQUIRED');
  assert.equal(reopened.get('terminal.run').safeCommand({ cmd: commands[0] + ' ../outside.txt' }), null);
});
