'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { realpathSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright');
const { pack, unpack } = require('../core/update-package');
const { apply, layout } = require('../installer/update-worker');
const { createWorkspacePermissions } = require('../core/workspace-permissions');

async function main() {
  const previous = process.env.LOKALAI_UPDATE_FROM;
  const published = process.env.LOKALAI_NIGHTLY_PACKAGES;
  const from = published ? '0.4.0-nightly.106' : '0.3.0';
  const to = published ? '0.4.0-nightly.109' : require('../package.json').version;
  async function publishedPackage(version, sha) {
    const bytes = await fs.readFile(path.join(published, version + '.gz'));
    assert.equal(require('node:crypto').createHash('sha256').update(bytes).digest('hex'), sha);
    return bytes;
  }
  if (!previous && !published) throw new Error('Set LOKALAI_UPDATE_FROM to a checkout of the previous release');
  const current = path.resolve(__dirname, '..');
  const fixture = await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()), 'lokalai-update-electron-'));
  const localAppData = path.join(fixture, 'LocalAppData');
  const root = path.join(localAppData, 'LokalAI', 'app');
  const project = path.join(fixture, 'Внешний проект');
  const sqlite = path.join(root, 'data', 'lokalai.sqlite');
  const calls = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/health') return res.end('{"status":"ok"}');
    if (req.url === '/props') return res.end('{"default_generation_settings":{"n_ctx":16384}}');
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push(JSON.parse(Buffer.concat(chunks)));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"Модель отвечает"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  let electron;
  async function launch() {
    electron = await _electron.launch({ env: { ...process.env, LOCALAPPDATA: localAppData }, args: [root, '--user-data-dir=' + path.join(fixture, 'profile'),
      ...(process.env.LOKALAI_TEST_NO_SANDBOX === '1' ? ['--no-sandbox'] : [])] });
    const window = await electron.firstWindow();
    await window.getByText('Чем помочь?').waitFor();
    return window;
  }

  async function close(window) {
    const process = electron.process();
    const exited = process.exitCode === null ? once(process, 'exit') : Promise.resolve();
    await window?.evaluate(() => window.api.invoke('app:quit')).catch(() => {});
    const timer = setTimeout(() => process.kill(), 5000);
    try { await exited; } finally { clearTimeout(timer); electron = null; }
  }

  let window;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await fs.mkdir(path.dirname(root), { recursive: true });
    await fs.mkdir(project);
    if (published) {
      unpack(await publishedPackage(from, '5cc3e075797054469d98fac33fa007a81a56e128dad8bc4fd981af8755618a6d'), root);
      await fs.cp(path.join(current, 'config'), path.join(root, 'config'), { recursive: true });
    } else await fs.cp(previous, root, { recursive: true });
    await fs.symlink(path.join(current, 'node_modules'), path.join(root, 'node_modules'), 'junction');
    const configFile = path.join(root, 'config', 'config.json');
    const config = JSON.parse(await fs.readFile(configFile, 'utf8'));
    Object.assign(config.engine, { autoStart: false, mode: 'llama', port: server.address().port, modelId: 'retained-local-model' });
    config.orchestration = { mode: 'autonomous', project: 'old-project' };
    await fs.writeFile(configFile, JSON.stringify(config));
    window = await launch();
    assert.equal((await window.evaluate(() => window.api.invoke('app:ready'))).version, from);
    const convId = await window.evaluate(async () => {
      const entry = await window.api.invoke('conversations:new');
      await window.api.invoke('conversations:title', { id: entry.current, title: 'Сохраняемый диалог' });
      await window.api.invoke('memory:add', { text: 'Сохраняемая запись памяти' });
      return entry.current;
    });
    await close(window);
    const permissions = createWorkspacePermissions(path.join(root, 'data', 'workspace-permissions.json'));
    const workspaceId = permissions.add(project);
    permissions.setAndroidPolicy(workspaceId, { image: '', emulator: false, physicalInstall: false, exportApk: true });
    permissions.bind(convId, workspaceId);
    const bundle = path.join(fixture, 'update.gz');
    const loc = layout(root);
    const stage = path.join(loc.home, 'stage-1');
    if (published) {
      unpack(await publishedPackage(to, '15aa768ed18080e9f56009abb3653ce7eee182575537def12884536e59e37a01'), stage);
      assert.ok(require('../main/app-updates').lockMatches(root, stage));
    } else {
      pack(current, bundle);
      unpack(await fs.readFile(bundle), stage);
    }
    await apply(root, stage, sqlite, async () => {
      window = await launch();
      const state = await window.evaluate(async () => ({
        app: await window.api.invoke('app:ready'),
        conversations: await window.api.invoke('conversations:list'),
        memory: await window.api.invoke('memory:list'),
      }));
      assert.equal(state.app.version, to);
      assert.equal(state.app.modelId, 'retained-local-model');
      assert.ok(state.conversations.items.some(({ title }) => title === 'Сохраняемый диалог'));
      assert.ok(state.memory.some(({ text }) => text === 'Сохраняемая запись памяти'));
      const id = state.conversations.items.find(({ title }) => title === 'Сохраняемый диалог').id;
      await window.evaluate(async (id) => {
        await window.api.invoke('conversations:open', id);
        const prefs = await window.api.invoke('project:settings');
        if (prefs.settings.mode !== 'autonomous') throw new Error('Saved autonomous settings were lost');
      }, id);
      const workspace = await window.evaluate(() => window.api.invoke('project:permissions'));
      assert.equal(workspace.active, workspaceId);
      assert.equal(workspace.projects[0].root, project);
      assert.equal(workspace.projects[0].available, true);
      assert.equal(workspace.projects[0].androidPolicy.exportApk, true);
      await window.locator('#input').fill('Привет');
      await window.locator('#btn-send').click();
      await window.getByText('Модель отвечает', { exact: true }).waitFor();
      assert.equal(calls.length, 1);
      assert.equal(calls[0].messages.at(-1).content, 'Привет');
      const history = await window.evaluate(() => window.api.invoke('app:ready'));
      assert.ok(history.history.some(({ role, content }) => role === 'user' && content === 'Привет'));
      return true;
    });
    assert.equal(JSON.parse(await fs.readFile(path.join(loc.previous, 'package.json'), 'utf8')).version, from);
    console.log('APP UPDATE ELECTRON PASS');
  } finally {
    if (electron) await close(window);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(fixture, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
