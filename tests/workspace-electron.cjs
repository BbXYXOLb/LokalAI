'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs/promises');
const { createServer } = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright');

async function main() {
  const root = path.join(__dirname, '..');
  const copy = await fs.mkdtemp(path.join(os.tmpdir(), 'lokalai-workspace-electron-'));
  const requests = [];
  let electron;
  async function closeApplication() {
    if (!electron) return;
    const child = electron.process();
    if (child.exitCode == null && child.signalCode == null) {
      const exit = once(child, 'exit');
      const windows = electron.windows();
      if (windows.length) windows[0].evaluate(() => { void window.api.invoke('app:quit'); }).catch(() => {});
      await Promise.race([exit, delay(2500, null, { ref: false })]);
      if (child.exitCode == null && child.signalCode == null) {
        child.kill('SIGKILL');
        await exit;
      }
    }
    electron = null;
  }
  const server = createServer(async (req, res) => {
    const send = (data) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    const route = new URL(req.url, 'http://localhost').pathname;
    if (route === '/health') return send({ status: 'ok' });
    if (route === '/v1/models') return send({ data: [{ id: 'local-test', meta: { n_ctx: 65536 } }] });
    if (route === '/props') return send({ default_generation_settings: { n_ctx: 4096 } });
    if (route !== '/v1/chat/completions') return res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const call = JSON.parse(raw);
    requests.push(call);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const frame = (delta, extra = {}) => {
      res.write('data: ' + JSON.stringify({ choices: [{ delta }], ...extra }) + '\n\n');
    };
    const toolCalls = !call.messages.some((message) => message.role === 'tool');
    if (toolCalls) {
      frame({ content: 'Просматриваю песочницу.' });
      frame({ tool_calls: [{ index: 0, id: 'tool1', function: { name: 'fs.list', arguments: '{}' } }] });
    } else {
      frame({ reasoning_content: 'Файлы уже получены.' });
      frame({ content: '## Готово' });
    }
    frame({}, {
      usage: { prompt_tokens: 32, completion_tokens: 8, total_tokens: 40 },
      timings: { prompt_n: 30, cache_n: 2, predicted_n: 8, predicted_ms: 200, predicted_per_second: 40 },
    });
    res.end('data: [DONE]\n\n');
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await Promise.all(['core', 'main', 'renderer', 'telegram', 'config', 'package.json'].map((name) => fs.cp(path.join(root, name), path.join(copy, name), { recursive: true })));
    await fs.symlink(path.join(root, 'node_modules'), path.join(copy, 'node_modules'), 'junction');
    const file = path.join(copy, 'config', 'config.json');
    const cfg = JSON.parse(await fs.readFile(file, 'utf8'));
    cfg.engine.autoStart = false;
    cfg.engine.modelId = 'local-test';
    cfg.engine.port = server.address().port;
    cfg.engine.apiKey = 'local-test-key';
    await fs.writeFile(file, JSON.stringify(cfg));
    const launch = () => _electron.launch({
      executablePath: process.env.LOKALAI_TEST_ELECTRON || undefined,
      args: [copy, '--user-data-dir=' + path.join(copy, 'profile'),
        ...(process.env.LOKALAI_TEST_NO_SANDBOX === '1' ? ['--no-sandbox'] : [])],
    });
    electron = await launch();
    let page = await electron.firstWindow();
    await page.getByText('Чем помочь?').waitFor();
    assert.equal(await page.evaluate(() => typeof require), 'undefined');
    assert.ok(await page.evaluate(async () => {
      try { await window.api.invoke('forbidden'); } catch { return true; }
      return false;
    }));
    await page.getByRole('button', { name: 'Инструменты', exact: true }).click();
    await page.getByRole('combobox', { name: 'Разрешение · fs.list' }).waitFor();
    await page.getByRole('button', { name: 'Чаты', exact: true }).click();
    await page.locator('#input').fill('Покажи список файлов');
    await page.locator('#btn-send').click();
    await page.getByRole('heading', { name: 'Готово', exact: true }).waitFor();
    assert.equal(requests.length, 2);
    assert.equal(requests[0].stream, true);
    assert.equal(requests[1].messages.at(-1).role, 'tool');
    assert.equal(await page.locator('.msg.assistant').count(), 1);
    await page.locator('#activity-list').getByText('fs.list', { exact: true }).click();
    await page.getByText('Параметры', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Модель', exact: true }).click();
    await page.getByText('4 096', { exact: true }).waitFor();
    await page.locator('#task-metrics dd').filter({ hasText: /^80$/ }).waitFor();
    await closeApplication();
    electron = await launch();
    page = await electron.firstWindow();
    await page.getByRole('heading', { name: 'Готово', exact: true }).waitFor();
    await page.locator('#activity-list').getByText('fs.list', { exact: true }).waitFor();
    console.log('WORKSPACE-ELECTRON PASS');
  } finally {
    await closeApplication();
    server.close();
    await fs.rm(copy, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
