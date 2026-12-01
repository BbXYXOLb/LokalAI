'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWorkspacePermissions, isProjectConversation } = require('../core/workspace-permissions');
const { buildTools } = require('../core/tools');
const { createAgent } = require('../core/agent');

function fixture(t) {
  const tempRoot = (fs.realpathSync.native || fs.realpathSync)(os.tmpdir());
  const temp = fs.mkdtempSync(path.join(tempRoot, 'lokalai-permissions-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
  const root = path.join(temp, 'Рабочий проект');
  const other = path.join(temp, 'Другой проект');
  fs.mkdirSync(root);
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(root, 'a.txt'), 'данные');
  fs.writeFileSync(path.join(other, 'b.txt'), 'закрыто');
  const file = path.join(temp, 'state.json');
  const manager = createWorkspacePermissions(file);
  const id = manager.add(root);
  const otherId = manager.add(other);
  return { temp, root, other, manager, id, otherId, file };
}

test('project access is granular, persisted and isolated between chats and child tasks', async (t) => {
  const { root, other, manager, id, otherId, file } = fixture(t);
  manager.bind(1, id);
  manager.bind(2, otherId);
  const scope = manager.scope(id);
  const registry = buildTools({}, { scope });
  assert.equal((await registry.call('fs.read', { path: 'a.txt' })).result.content, 'данные');
  assert.equal((await registry.call('fs.list', {})).result.path, root);
  assert.equal((await registry.call('fs.write', { path: 'a.txt', content: 'new' })).operation, 'edit');
  assert.equal((await registry.call('fs.write', { path: 'new.txt', content: 'new' })).operation, 'create');
  assert.equal((await registry.call('fs.read', { path: path.join(other, 'b.txt') })).code, 'ACCESS_DENIED');
  assert.equal((await registry.call('fs.read', { path: '../Другой проект/b.txt' })).code, 'ACCESS_DENIED');
  assert.equal(manager.canShare(1), false);
  assert.equal(isProjectConversation(file, 1), true);
  const child = scope.inherit();
  manager.set(id, { read: true, list: true, create: true, edit: true, share: true });
  assert.equal((await registry.call('fs.write', { path: 'new.txt', content: 'new' })).ok, true);
  assert.equal((await registry.call('fs.write', { path: 'a.txt', content: 'changed' })).ok, true);
  assert.equal((await registry.call('fs.delete', { path: 'a.txt' })).operation, 'delete');
  assert.throws(() => child.check('a.txt', 'edit'), { code: 'ACCESS_DENIED' });
  assert.equal(manager.canShare(1), true);
  assert.equal(manager.canShare(2), false);
  const reopened = createWorkspacePermissions(file);
  assert.equal(reopened.chat(1).active, id);
  assert.equal(reopened.chat(2).active, otherId);
  assert.equal(reopened.scope(id).check('a.txt', 'read'), path.join(root, 'a.txt'));
  manager.set(id, {});
  assert.throws(() => child.check('a.txt', 'read'), { code: 'ACCESS_DENIED' });
  manager.bind(1, null);
  assert.equal(manager.canShare(1), false);
  manager.remove(id);
  assert.throws(() => manager.protect(path.join(root, 'a.txt'), 'read'), { code: 'ACCESS_DENIED' });
  assert.equal(fs.existsSync(path.join(root, 'a.txt')), true);
});

test('junctions, alternate tools and unbound paths do not grant project access', async (t) => {
  const { root, other, manager, id } = fixture(t);
  fs.symlinkSync(other, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const registry = buildTools({}, { scope: manager.scope(id) });
  assert.equal((await registry.call('fs.read', { path: 'link/b.txt' })).code, 'ACCESS_DENIED');
  assert.equal((await registry.call('document.create', { output: 'link/test.docx', text: 'тест' })).code, 'ACCESS_DENIED');
  assert.equal((await registry.call('project.create', { name: 'link' })).code, 'ACCESS_DENIED');
  assert.equal((await registry.call('terminal.run', { cmd: 'echo test' })).operation, 'terminal');
  manager.set(id, { terminal: true });
  assert.equal((await registry.call('terminal.run', { cmd: 'echo test' })).operation, 'git');
  assert.equal((await registry.call('project.run', { name: 'link', cmd: 'echo test' })).code, 'ACCESS_DENIED');
  manager.set(id, { terminal: true, git: true });
  assert.match((await registry.call('terminal.run', { cmd: 'echo test' })).result.stdout, /test/);
  const unbound = buildTools({ safety: { sandboxRoot: path.dirname(root) }, paths: { projectsDir: path.dirname(root) } },
    { protect: manager.protect, hasProjects: manager.hasProjects });
  assert.equal((await unbound.call('fs.read', { path: path.join(root, 'a.txt') })).code, 'ACCESS_DENIED');
  assert.equal((await unbound.call('fs.delete', { path: path.dirname(root) })).code, 'ACCESS_DENIED');
  assert.equal((await unbound.call('terminal.run', { cmd: 'echo test', cwd: root })).code, 'ACCESS_DENIED');
  assert.equal(registry.get('browser.goto'), null);
  fs.renameSync(root, root + '-old');
  fs.mkdirSync(root);
  assert.throws(() => manager.scope(id).check('.', 'list'), { code: 'ACCESS_DENIED' });
});

test('interactive grants expire as specified and denial stops a tool batch without another model call', async (t) => {
  const { id, manager, file } = fixture(t);
  const scope = manager.scope(id);
  const tools = buildTools({}, { scope });
  const write = () => tools.call('fs.write', { path: 'a.txt', content: 'new' });
  assert.equal((await scope.run(write, () => 'once')).ok, true);
  assert.equal((await write()).code, 'ACCESS_DENIED');
  assert.equal((await scope.run(write, () => 'session')).ok, true);
  assert.equal((await write()).ok, true);
  assert.throws(() => createWorkspacePermissions(file).scope(id).check('a.txt', 'edit'), { code: 'ACCESS_DENIED' });
  manager.set(id, { read: true });
  assert.equal((await scope.run(write, () => 'always')).ok, true);
  assert.equal(createWorkspacePermissions(file).scope(id).check('a.txt', 'edit'), path.join(scope.root, 'a.txt'));
  manager.set(id, { read: true });
  let prompts = 0;
  let requests = 0;
  const agent = createAgent({
    llm: { async chatComplete() {
      requests++;
      return { toolCalls: [
        { id: 'one', name: 'fs.write', arguments: { path: 'a.txt', content: 'new' } },
        { id: 'two', name: 'fs.delete', arguments: { path: 'a.txt' } },
      ] };
    } },
    tools: { openai: tools.openai, call: (name, args) => scope.run(() => tools.call(name, args), () => { prompts++; return null; }) },
  });
  const result = await agent.run({ prompt: 'Измени файл' });
  assert.equal(result.reason, 'workspace-permission');
  assert.equal(result.history.filter(({ role }) => role === 'tool').length, 2);
  assert.equal(requests, 1);
  assert.equal(prompts, 1);
});
