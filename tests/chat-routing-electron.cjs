'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { realpathSync } = require('node:fs');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright');

async function main() {
  const copy = await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()), 'lokalai-chat-routing-electron-'));
  const root = path.resolve(__dirname, '..');
  const sent = [];
  const simple = 'Создай файл hello.txt с текстом „Привет, мир!“ в рабочей папке';
  const invalid = 'Разработай проект с проверкой';
  const malformed = JSON.stringify({ kind:'development', goal:invalid, stages:[{ title:'A', after:[1] }] });
  const server = createServer(async (req, res) => {
    const route = new URL(req.url, 'http://127.0.0.1').pathname;
    const json = (value) => res.end(JSON.stringify(value));
    if (route === '/health') return json({ status: 'ok' });
    if (route === '/v1/models') return json({ data: [{ id: 'mock-model' }] });
    if (route === '/props') return json({ default_generation_settings: { n_ctx: 16384 } });
    if (route !== '/v1/chat/completions') return res.writeHead(404).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const msg = JSON.parse(Buffer.concat(chunks));
    const user = msg.messages.findLast(({ role }) => role === 'user').content;
    let kind = 'chat';
    let delta = { content: 'Ответ модели' };
    let finish = 'stop';
    let input;
    try { input = JSON.parse(user); } catch { /* Plain conversation. */ }
    if (msg.messages[0].content.includes('Ты интерпретатор намерения')) {
      kind = 'intent';
      delta.content = input.original === invalid ? malformed : JSON.stringify({ goal: input.original, kind: input.original.includes('Разработай') ? 'development' : 'action' });
    } else if (user.includes('Разбей исходную цель')) {
      kind = 'plan';
      delta.content = JSON.stringify({ tasks: [{
        id: 'report', title: 'Отчёт', goal: 'Запиши отчёт', model: 'local', priority: 3, dependencies: [],
        files: ['report.txt'], artifacts: ['report.txt'], criteria: [{ type: 'changed', path: 'report.txt' }],
      }] });
    } else {
      const completed = msg.messages.filter(({ role }) => role === 'tool').at(-1);
      const target = input?.task ? ['fs.write', { path: 'report.txt', content: 'Отчёт ' + sent.length }] :
        user === simple ? ['fs.write', { path:'hello.txt', content:'Привет, мир!' }] :
        user.includes('Какие файлы') ? ['fs.list', { path: '.' }] :
        user.includes('Создай текстовый файл') ? ['fs.write', { path: 'answer.txt', content: 'Проверка' }] : null;
      kind = input?.task ? 'stage' : 'chat';
      if (target && !completed) {
        finish = 'tool_calls';
        delta = { tool_calls: [{ index: 0, id: 'call-' + sent.length, type: 'function',
          function: { name: target[0], arguments: JSON.stringify(target[1]) } }] };
      }
    }
    sent.push({ kind, msg });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: finish }],
      usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 } }) + '\n\ndata: [DONE]\n\n');
  });
  let app;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await Promise.all(['core', 'main', 'renderer', 'telegram', 'config', 'package.json'].map((file) =>
      fs.cp(path.join(root, file), path.join(copy, file), { recursive: true })));
    await fs.symlink(path.join(root, 'node_modules'), path.join(copy, 'node_modules'), 'junction');
    const configFile = path.join(copy, 'config', 'config.json');
    const cfg = JSON.parse(await fs.readFile(configFile));
    cfg.orchestration = { mode: 'autonomous', project: 'old-missing-project' };
    Object.assign(cfg.engine, { autoStart: false, mode: 'llama', port: server.address().port, modelId: 'mock-model' });
    await fs.writeFile(configFile, JSON.stringify(cfg));
    app = await _electron.launch({
      args: [copy, '--user-data-dir=' + path.join(copy, 'profile'),
        ...(process.env.LOKALAI_TEST_NO_SANDBOX === '1' ? ['--no-sandbox'] : [])],
    });
    const page = await app.firstWindow();
    page.setDefaultTimeout(10000);
    await page.getByText('Чем помочь?').waitFor();
    await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); });
    const sandbox = path.join(copy, 'data', 'projects');
    assert.ok((await fs.stat(sandbox)).isDirectory());
    const external = path.join(copy, 'external');
    const missing = path.join(copy, 'missing');
    for (const dir of [external, missing]) await fs.mkdir(dir);
    const registered = await page.evaluate(async (folders) => {
      const ids = [];
      for (const root of folders) {
        await window.api.invoke('project:permissions', { action: 'add', root, activate: true });
        const { active } = await window.api.invoke('project:permissions');
        const result = await window.api.invoke('project:permissions', {
          action: 'save', id: active, permissions: { read: true, list: true, create: true, edit: true },
        });
        if (!result.ok) throw new Error(result.error);
        ids.push(active);
      }
      return ids;
    }, [external, missing]);
    await fs.rmdir(missing);

    const chat = () => page.getByRole('button', { name: 'Чаты', exact: true }).click();
    const send = async (text, review, error) => {
      const start = sent.length;
      await page.locator('#input').fill(text);
      await page.locator('#btn-send').click();
      if (review) await page.getByRole('button', { name: 'Запустить по заданию' }).click();
      await page.waitForFunction(({ error }) => {
        const status = document.querySelector('#chat-meta').textContent;
        return error ? status.includes(error) : status.startsWith('Готово') || status.includes('приостановлен');
      }, { error }).catch(async (failure) => {
        throw new Error(text + ' · ' + await page.locator('#chat-meta').textContent() + ' · ' +
          JSON.stringify(sent.slice(start).map(({ kind }) => kind)), { cause: failure });
      });
      return sent.slice(start);
    };

    await page.evaluate(async () => {
      await window.api.invoke('project:settings', { mode:'auto' });
      await window.api.invoke('intent:settings', { global:'auto', project:'' });
    });
    await page.locator('#btn-conv-new').click();
    await page.getByText('Чем помочь?').waitFor();
    await page.locator('#thinking-level').selectOption('standard');
    const first = await send(simple, false);
    assert.deepEqual(first.map(call => call.kind), ['chat','chat']);
    assert.ok(first[0].msg.tools.some(tool => tool.function.name === 'fs.write'));
    assert.equal(await fs.readFile(path.join(sandbox, 'hello.txt'), 'utf8'), 'Привет, мир!');
    await page.locator('#input').fill(invalid);
    await page.locator('#btn-send').click();
    await page.locator('#diagnostic-details').click();
    const report = JSON.parse(await page.locator('#diagnostic-report').textContent());
    assert.equal(report.phase, 'intent-validation');
    assert.equal(report.field, 'stages[0].after');
    assert.equal(report.response, malformed);
    assert.equal(report.finish_reason, 'stop');
    assert.equal(report.parsing, 'ok');
    await page.keyboard.press('Escape');
    const restored = await page.evaluate(() => window.api.invoke('app:ready'));
    assert.ok(restored.diagnostics.some(item => item.id === report.id && item.response === malformed));

    const levels = ['fast','standard','deep','maximum'];
    assert.deepEqual(await page.locator('#thinking-level option').evaluateAll(nodes=>nodes.map(n=>n.value)),levels);
    for (const [i,mode] of ['agent', 'auto', 'project', 'autonomous'].entries()) {
      await page.locator('#thinking-level').selectOption(levels[i]);
      for (const intent of ['direct', 'auto', 'review', 'collaborate']) {
        for (const [location, id] of [['sandbox', ''], ['external', registered[0]], ['missing', registered[1]]]) {
          const prefs = await page.evaluate(async ({ mode, intent }) => {
            const project = await window.api.invoke('project:settings', { mode });
            const compiler = await window.api.invoke('intent:settings', { global: intent, project: '' });
            return project.ok && compiler.ok;
          }, { mode, intent });
          assert.equal(prefs, true);
          await page.locator('#btn-conv-new').click();
          await page.getByText('Чем помочь?').waitFor();
          const selector = page.locator('#project-chat-select');
          if (id) await selector.selectOption(id);
          await page.waitForFunction((id) => document.querySelector('#project-chat-select').value === id, id);
          await page.waitForFunction(async ({ id, intent }) => {
            const binding = await window.api.invoke('project:permissions');
            const compiler = await window.api.invoke('intent:compile', { action: 'restore' });
            return (binding.active || '') === id && compiler.mode === intent;
          }, { id, intent });
          const review = intent === 'review' || intent === 'collaborate';
          const tag = [mode, intent, location].join('/');
          for (const text of ['Привет', 'Как дела?', 'Что ты умеешь?', 'Что такое протокол?', 'Продолжи предыдущую задачу']) {
            const calls = await send(text, false);
            assert.deepEqual(calls.map(({ kind }) => kind), ['chat'], tag + ' ' + text);
            if (!text.startsWith('Продолжи')) assert.equal(calls[0].msg.tools?.length ?? 0, 0);
            assert.equal(calls[0].msg.messages.findLast(({ role }) => role === 'user').content, text);
          }
          for (const text of ['Какие файлы есть в песочнице?', 'Создай текстовый файл']) {
            const calls = await send(text, false, location === 'missing' ? 'Рабочая директория проекта отсутствует' : undefined);
            assert.deepEqual(calls.map(({ kind }) => kind),
              ['chat', ...(location === 'missing' ? [] : ['chat'])], tag + ' ' + text);
            if (location !== 'missing') {
              assert.match(calls.at(-1).msg.messages.at(-1).content, /"ok":true/);
            }
          }
          const error = location === 'missing' ? 'Рабочая директория проекта отсутствует' : undefined;
          const calls = await send('Разработай приложение', review, error);
          const expected = error ? [] : ['plan', 'stage', 'stage'];
          assert.deepEqual(calls.map(({ kind }) => kind), [...(intent === 'direct' ? [] : ['intent']), ...expected], tag);
          if (error) {
            const state = await page.evaluate(() => window.api.invoke('app:ready'));
            assert.ok(state.diagnostics.some(({ code }) => code === 'WORKSPACE_MISSING'), tag);
          } else {
            const { run } = await page.evaluate(() => window.api.invoke('project:plan'));
            assert.equal(run.level,levels[i]);
            assert.ok(run.workspaceId);
            if (location === 'sandbox') assert.equal(path.dirname(run.root), sandbox);
            else assert.equal(run.root, external);
            assert.match(await fs.readFile(path.join(run.root, 'report.txt'), 'utf8'), /^Отчёт /);
            await chat();
          }
        }
      }
    }
    assert.equal(await fs.readFile(path.join(sandbox, 'answer.txt'), 'utf8'), 'Проверка');
    assert.equal(await fs.readFile(path.join(external, 'answer.txt'), 'utf8'), 'Проверка');

    await page.evaluate(async () => {
      await window.api.invoke('intent:settings', { global: 'direct', project: '' });
      await window.api.invoke('project:settings', { mode: 'project', autoContinue: false });
    });
    await page.locator('#btn-conv-new').click();
    await page.getByText('Чем помочь?').waitFor();
    assert.deepEqual((await send('Разработай приложение', false)).map(({ kind }) => kind), ['plan']);
    await chat();
    assert.deepEqual((await send('Продолжи предыдущую задачу', false)).map(({ kind }) => kind), ['stage', 'stage']);
    const { run } = await page.evaluate(() => window.api.invoke('project:plan'));
    assert.equal(run.status, 'done');
    assert.equal(run.workspaceKind, 'sandbox');
    console.log('CHAT-ROUTING-ELECTRON PASS');
  } finally {
    if (app) {
      const child = app.process();
      if (child.exitCode == null && child.signalCode == null) {
        const exit = once(child, 'exit');
        app.windows()[0]?.evaluate(() => { void window.api.invoke('app:quit'); }).catch(() => {});
        await Promise.race([exit, delay(2500, null, { ref: false })]);
        if (child.exitCode == null && child.signalCode == null) { child.kill('SIGKILL'); await exit; }
      }
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(copy, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
