'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { realpathSync } = require('node:fs');
const { createServer } = require('node:http');
const { once } = require('node:events');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright');

function sample() {
  const size = 48000 * 3 * 2;
  const wav = Buffer.alloc(44 + size);
  for (const [offset, tag] of [[0, 'RIFF'], [8, 'WAVE'], [12, 'fmt '], [36, 'data']]) wav.write(tag, offset);
  for (const [offset, value] of [[4, 36 + size], [16, 16], [24, 48000], [28, 96000], [40, size]]) wav.writeUInt32LE(value, offset);
  for (const [offset, value] of [[20, 1], [22, 1], [32, 2], [34, 16]]) wav.writeUInt16LE(value, offset);
  for (let i = 12000; i < 54000; i++) wav.writeInt16LE(Math.round(10000 * Math.sin(i / 17)), 44 + i * 2);
  return wav;
}

async function main() {
  const root = path.resolve(__dirname, '..');
  const copy = await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()), 'lokalai-голос-'));
  let audioRequests = 0;
  let intentRequests = 0;
  const server = createServer(async (req, res) => {
    const route = new URL(req.url, 'http://127.0.0.1').pathname;
    if (route !== '/inference' && req.headers.authorization !== 'Bearer electron-fixture') {
      return res.writeHead(401).end('Invalid API Key');
    }
    if (route === '/v1/models') return res.end('{"data":[{"id":"mock-model"}]}');
    if (route === '/health') return res.end('{"status":"ok"}');
    if (route === '/props') return res.end('{"default_generation_settings":{"n_ctx":16384}}');
    if (route === '/inference') {
      audioRequests++;
      for await (const _chunk of req) { /* Consume the WAV stream. */ }
      return res.end('{"text":"Квен, текущий прогресс"}');
    }
    if (route !== '/v1/chat/completions') return res.writeHead(404).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks));
    const compiler = input.messages[0]?.content.includes('Ты интерпретатор намерения');
    if (!compiler) return res.writeHead(400).end();
    assert.equal(input.tools, undefined);
    const command = JSON.parse(input.messages[1].content);
    intentRequests++;
    const spec = intentRequests === 1 ?
      { kind: 'ambiguous', goal: 'Исправить VPN', question: 'Исправить сборку или подключение?' } :
      { kind: 'development', goal: 'Исправить сборку VPN', criteria: ['Сборка проходит'], stages: [{ title: 'Проверить сборку', after: [] }] };
    assert.equal(command.original, 'Почини VPN');
    if (intentRequests === 2) assert.equal(command.answers[0].answer, 'Сборку');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: JSON.stringify(spec) }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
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
    Object.assign(cfg.engine, { autoStart: false, mode: 'llama', apiKey: 'electron-fixture', port: server.address().port, modelId: 'mock-model' });
    cfg.voice = { port: server.address().port, wake: true };
    cfg.intent = { mode: 'review' };
    await fs.writeFile(configFile, JSON.stringify(cfg));
    const audio = path.join(copy, 'тест.wav');
    await fs.writeFile(audio, sample());
    app = await _electron.launch({ args: [copy, '--user-data-dir=' + path.join(copy, 'profile'), '--use-fake-device-for-media-stream',
      '--use-file-for-fake-audio-capture=' + audio,
      ...(process.env.LOKALAI_TEST_NO_SANDBOX === '1' ? ['--no-sandbox'] : [])] });
    const page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    await page.getByText('Чем помочь?').waitFor();
    await page.getByRole('button', { name: 'Настройки', exact: true }).click();
    await page.evaluate(() => window.SettingsCenter.choose('models'));
    await page.getByText('Профили запуска', { exact: true }).click();
    const form = page.locator('#engine-profile-form');
    await form.getByLabel('Название').fill('WSL fixture');
    await form.getByLabel('Скрипт или исполняемый файл (абсолютный путь)', { exact: true }).fill('/home/user/launch-fixture');
    await form.getByLabel('Порт', { exact: true }).fill(String(server.address().port));
    await form.getByLabel('Идентификатор модели').fill('mock-model');
    await form.getByLabel('Авторизация').selectOption('legacy');
    await form.getByRole('button', { name: 'Сохранить профиль' }).click();
    await page.locator('#engine-profile option').filter({ hasText: 'WSL fixture' }).waitFor({ state: 'attached' });
    await page.locator('#engine-profile').selectOption({ label: 'WSL fixture' });
    await page.getByRole('button', { name: 'Применить профиль' }).click();
    await page.locator('#engine-note').getByText('Профиль применён').waitFor();
    assert.equal((await page.evaluate(() => window.api.invoke('engine:check'))).status.model, 'mock-model');
    await page.locator('#engine-profile').selectOption({ label: 'WSL fixture' });
    await form.getByLabel('Авторизация').selectOption('profile');
    assert.equal(await form.getByLabel('API-ключ профиля').getAttribute('type'), 'password');
    await page.getByLabel('Поиск настроек').fill('Top K');
    await page.locator('#settings-content').getByRole('button', { name: 'Контекст и генерация' }).waitFor();
    await page.getByRole('button', { name: 'Чаты', exact: true }).click();
    await page.getByRole('button', { name: 'Слушать имя', exact: true }).click();
    await page.getByText('Нет измеримого прогресса.').waitFor();
    assert.equal(intentRequests, 0);
    assert.ok(audioRequests > 0);
    await page.getByRole('button', { name: 'Слушать имя', exact: true }).click();
    await page.locator('#voice-status').getByText('Микрофон выключен').waitFor();
    await page.locator('#input').fill('Почини VPN');
    await page.locator('#btn-send').click();
    await page.getByText('Исправить сборку или подключение?').waitFor();
    await page.locator('#input').fill('Сборку');
    await page.locator('#btn-send').click();
    await page.getByRole('button', { name: 'Запустить по заданию' }).waitFor();
    assert.match(await page.locator('#intent-spec').inputValue(), /Исправить сборку VPN/);
    const draft = await page.evaluate(() => window.api.invoke('intent:compile', { action: 'restore' }));
    assert.equal(draft.draft.answers.length, 1);
    assert.equal(intentRequests, 2);
    console.log('SETTINGS-VOICE-ELECTRON PASS (искусственный аудиосигнал, ответы STT и LLM имитируются)');
  } finally {
    await app?.close();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(copy, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
