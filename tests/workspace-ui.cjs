'use strict';

// Проверка renderer в настоящем Chromium с подменой границы IPC.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const path = require('node:path');
const { createServer } = require('node:http');
const fs = require('node:fs/promises');

async function main() {
  const root = path.join(__dirname, '..');
  const server = createServer(async (req, res) => {
    const file = path.resolve(root, '.' + req.url);
    if (!file.startsWith(root + path.sep)) { res.writeHead(404).end(); return; }
    try {
      const body = await fs.readFile(file);
      const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };
      res.writeHead(200, { 'content-type': mime[path.extname(file)] || 'application/octet-stream' }).end(body);
    } catch {
      res.writeHead(req.url === '/favicon.ico' ? 204 : 404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.LOKALAI_TEST_CHROMIUM || undefined });
    const page = await browser.newPage({ viewport: { width: 1180, height: 760 } });
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
    const generation = require('../core/generation');
    await page.addInitScript((generation) => {
      const listeners = {};
      const calls = window.ipcCalls = [];
      const history = Array.from({ length: 1800 }, (_, i) => ({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: 'Сообщение ' + i + '\n' + 'Строка\n'.repeat(i % 4),
      }));
      let current = 1;
      let resolveTurn;
      let settings = { profile: 'normal', custom: generation.defaults };
      const generationResponse = () => ({ ok: true, settings, fields: generation.fields,
        presets: generation.presets, actual: 131072, effective: { threshold: 104448, input: 122880, output: 8192 } });
      const items = [{ id: 1, title: 'Длинный диалог' }, { id: 2, title: 'Новый диалог' }];
      const empty = ['tasks:list', 'memory:list', 'workspace:logs'];
      const emit = window.emitIPC = (channel, data) => listeners[channel]?.forEach((listener) => listener(data));
      window.completeTurn = (result) => resolveTurn(result);
      window.api = {
        async invoke(channel, payload) {
          calls.push([channel, payload]);
          if (channel === 'generation:get') return generationResponse();
          if (channel === 'generation:profile') {
            settings = { ...settings, profile: payload };
            return generationResponse();
          }
          if (channel === 'generation:save') {
            settings = payload;
            return generationResponse();
          }
          if (empty.includes(channel)) return [];
          if (channel === 'app:ready') return { version: '0.1.0', convId: current, history };
          if (channel === 'conversations:list') return { current, items };
          if (channel === 'conversations:open') {
            current = payload;
            return { current, messages: current === 1 ? history : [] };
          }
          if (channel === 'engine:status') return { engine: { running: true, modelLoaded: true, model: 'llama-test', slotContext: 8192 } };
          if (channel === 'telegram:settings') return { config: { owner: '', steps: 8, tools: true, enabled: false, permissions: {} }, status: { state: 'offline' }, audit: [], effective: {} };
          if (channel === 'workspace:projects') return ['demo'];
          if (channel === 'workspace:automation') return { ok: true, enabled: false };
          if (channel === 'workspace:tools') return [{ name: 'fs.read', description: 'Чтение файла', mode: 'confirm' }];
          if (channel === 'agent:limits') return { maxAgentSteps: 100 };
          if (channel === 'chat:send' || channel === 'agent:continue') return new Promise((resolve) => { resolveTurn = resolve; });
          return { ok: true };
        },
        on(channel, callback) {
          (listeners[channel] ||= []).push(callback);
          return () => listeners[channel].splice(listeners[channel].indexOf(callback), 1);
        },
        send(channel) { calls.push([channel]); },
      };
    }, { defaults: generation.defaults, fields: generation.fields, presets: generation.presets });
    await page.goto('http://127.0.0.1:' + server.address().port + '/renderer/index.html');
    await page.getByRole('heading', { name: 'Длинный диалог' }).waitFor();
    await page.getByText('Сообщение 1799', { exact: false }).waitFor();
    assert.ok(await page.locator('#messages .msg').count() < 45);
    await page.locator('#jump-start').click();
    await page.getByText('Сообщение 0', { exact: true }).waitFor();
    assert.ok(await page.locator('#messages .msg').count() < 45);
    await page.locator('#toggle-inspector').click();
    assert.equal(await page.locator('#inspector').isVisible(), false);
    await page.locator('#toggle-inspector').click();
    await page.locator('#conv-list').getByText('Новый диалог').click();
    await page.getByText('Чем помочь?').waitFor();
    await page.locator('#file-input').setInputFiles({ name: 'план.txt', mimeType: 'text/plain', buffer: Buffer.from('Данные файла') });
    await page.getByRole('button', { name: 'Убрать план.txt' }).waitFor();
    const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j/lsAAAAASUVORK5CYII=', 'base64');
    await page.locator('#file-input').setInputFiles({ name: 'образец.png', mimeType: 'image/png', buffer: pixel });
    await page.getByRole('button', { name: 'Убрать образец.png' }).waitFor();
    await page.getByRole('button', { name: 'Настройки', exact: true }).click();
    await page.getByRole('button', { name: 'Параметры генерации', exact: true }).click();
    await page.getByRole('button', { name: 'Контекст и генерация', exact: true }).click();
    await page.getByText('Измеренный слот: 131072', { exact: false }).waitFor();
    await page.locator('#generation-fields [name="output"]').fill('6000');
    await page.locator('#generation-fields [name="output"]').press('Tab');
    await page.locator('#generation-form').getByRole('button', { name: 'Сохранить', exact: true }).click();
    await page.getByText('Настройки сохранены', { exact: true }).waitFor();
    assert.equal(await page.locator('#generation-profile').inputValue(), 'custom');
    await page.getByRole('button', { name: 'Чаты', exact: true }).click();
    await page.locator('#generation-chat-profile').selectOption('coding');
    await page.locator('#input').fill('Составь ответ');
    await page.locator('#btn-send').click();
    const payload = await page.evaluate(() => window.ipcCalls.find(([name]) => name === 'chat:send')[1]);
    assert.match(payload.messages.at(-1).content, /Данные файла/);
    assert.equal(payload.profile, 'coding');
    assert.equal(payload.attachments[0].name, 'образец.png');
    await page.getByRole('img', { name: 'образец.png' }).waitFor();
    await page.evaluate(() => {
      emitIPC('workspace:event', { convId: 2, entry: { kind: 'model', id: 1, seq: 1, state: 'running', step: 1, limit: 25 } });
      emitIPC('workspace:draft', { convId: 2, content: 'Промежуточный черновик', reasoning: 'Первое рассуждение' });
    });
    await page.getByText('Промежуточный черновик').waitFor();
    await page.evaluate(() => {
      emitIPC('workspace:draft', { convId: 2, stepComplete: true });
      emitIPC('workspace:event', { convId: 2, entry: { kind: 'tool', id: 3, seq: 3, state: 'running', name: 'fs.read', args: '{"token":"***"}', step: 1, limit: 25 } });
      emitIPC('workspace:event', { convId: 2, entry: { kind: 'tool', id: 3, seq: 4, state: 'done', name: 'fs.read', result: 'Файл прочитан', ms: 23 } });
      emitIPC('workspace:event', { convId: 2, entry: { kind: 'compression', seq: 5, before: 200, after: 100 } });
      emitIPC('workspace:event', { convId: 2, entry: { kind: 'model', id: 6, seq: 6, state: 'running', step: 2, limit: 25 } });
      emitIPC('workspace:metrics', { convId: 2, id: 6, metrics: { generationRate: 39, occupied: 97 } });
    });
    await page.getByText('Промежуточный черновик').waitFor();
    await page.locator('.msg.assistant summary').click();
    await page.getByText('Первое рассуждение').waitFor();
    await page.evaluate(() => emitIPC('workspace:draft', { convId: 2, stepComplete: true, content: 'Этап без промежуточных событий IPC' }));
    await page.getByText('Этап без промежуточных событий IPC').waitFor();
    await page.getByText('fs.read', { exact: true }).click();
    await page.getByText('Файл прочитан').waitFor();
    await page.getByText('Сжатие контекста', { exact: true }).click();
    await page.getByText('200 → 100 токенов (оценка)', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Модель', exact: true }).click();
    await page.getByText('39 ток/с', { exact: true }).waitFor();
    await page.evaluate(() => emitIPC('workspace:draft', { convId: 2, content: 'Повторяющийся черновик' }));
    await page.getByText('Повторяющийся черновик').waitFor();
    await page.evaluate(() => {
      emitIPC('workspace:draft', { convId: 2, discard: true });
      emitIPC('workspace:event', { convId: 2, entry: { kind: 'retry', seq: 7, attempt: 1, error: 'Зацикливание генерации' } });
    });
    await page.getByText('Повторяющийся черновик').waitFor({ state: 'detached' });
    await page.locator('#chat-meta').getByText('Зацикливание генерации · повтор 1').waitFor();
    await page.evaluate(() => emitIPC('chat:reasoning', { delta: 'Скрытая секция' }));
    await page.getByText('Скрытая секция').waitFor({ state: 'attached' });
    const finalReasoning = page.locator('.msg.assistant').last().locator('details.reasoning');
    await finalReasoning.locator('summary').click();
    await page.getByText('Скрытая секция').waitFor({ state: 'visible' });
    await page.evaluate(() => {
      emitIPC('chat:delta', { delta: '## Ответ\n\n```js\nconst value = 2;\n```\n[ссылка](https://example.com)\n<img src=x onerror=alert(1)>\n[опасная ссылка](javascript:alert(1))' });
      completeTurn({ ok: true, resumable: true });
    });
    await page.getByRole('heading', { name: 'Ответ' }).waitFor();
    await page.getByText('Скрытая секция').waitFor({ state: 'hidden' });
    assert.equal(await finalReasoning.getAttribute('open'), null);
    assert.equal(await page.locator('.msg.assistant').count(), 3);
    assert.equal(await page.locator('.hljs-keyword').textContent(), 'const');
    await page.getByRole('button', { name: 'Копировать', exact: true }).click();
    await page.getByText('Скопировано', { exact: true }).waitFor();
    assert.equal((await page.evaluate(() => navigator.clipboard.readText())).trim(), 'const value = 2;');
    assert.equal(await page.locator('.markdown img').count(), 0);
    assert.equal(await page.locator('a[href^="javascript:"]').count(), 0);
    await page.getByRole('link', { name: 'ссылка', exact: true }).click();
    assert.ok(await page.evaluate(() => window.ipcCalls.some(([channel]) => channel === 'workspace:link')));
    await page.locator('.msg.assistant').last().locator('summary').click();
    await page.getByText('Скрытая секция').waitFor();
    await finalReasoning.locator('summary').click();
    await page.getByText('Скрытая секция').waitFor({ state: 'hidden' });
    await page.getByText('Первое рассуждение').waitFor();
    await page.locator('#btn-continue').click();
    await page.locator('#btn-abort').click();
    assert.ok(await page.evaluate(() => window.ipcCalls.some(([channel]) => channel === 'chat:abort')));
    await page.evaluate(() => completeTurn({ ok: false, aborted: true }));
    await page.getByText('Остановлено', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Система', exact: true }).click();
    await page.evaluate(() => emitIPC('monitor:tick', { ts: Date.now(), host: { cpu: 38, ram: { total: 1000, used: 940 } }, gpu: {} }));
    await page.getByText('Мало свободной RAM').waitFor();
    assert.equal(await page.locator('#host-chart-list canvas').count(), 7);
    await page.getByRole('button', { name: 'Инструменты', exact: true }).click();
    await page.getByRole('combobox', { name: 'Разрешение · fs.read' }).selectOption('deny');
    assert.ok(await page.evaluate(() => window.ipcCalls.some(([channel, p]) => channel === 'workspace:policy' && p.mode === 'deny')));
    await page.getByRole('button', { name: 'Разрешения Telegram ↗' }).click();
    await page.locator('#telegram-panel').waitFor();
    await page.getByRole('button', { name: 'Проекты', exact: true }).click();
    await page.getByText('demo', { exact: true }).waitFor();
    assert.deepEqual(errors, []);
    console.log('WORKSPACE-UI PASS');
  } finally {
    await browser?.close();
    server.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
