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
  const fixture = await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()), 'lokalai-голос-'));
  const localAppData = path.join(fixture, 'локальный профиль');
  const copy = path.join(localAppData, 'LokalAI', 'app');
  await fs.mkdir(copy, { recursive: true });
  let expectedKey = 'electron-fixture';
  const receivedChat = [];
  let audioRequests = 0;
  let intentRequests = 0;
  const longIntent = 'Почини VPN.\n' + 'x'.repeat(49982) + '\nконец';

  const server = createServer(async (req, res) => {
    const route = new URL(req.url, 'http://127.0.0.1').pathname;
    if (route !== '/inference' && req.headers.authorization !== 'Bearer ' + expectedKey) {
      return res.writeHead(401).end('Invalid API Key');
    }
    if (route === '/v1/models') return res.end('{"data":[{"id":"mock-model"}]}');
    if (route === '/health') return res.end('{"status":"ok"}');
    if (route === '/props') return res.end('{"default_generation_settings":{"n_ctx":131072}}');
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
    if (!compiler) {
      receivedChat.push(input.messages.at(-1).content);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return res.end('data: {"choices":[{"delta":{"content":"Ответ из защищённого чата"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    }
    assert.equal(input.tools, undefined);
    const command = JSON.parse(input.messages[1].content);
    intentRequests++;
    const spec = intentRequests === 1 ?
      { kind: 'ambiguous', goal: 'Исправить VPN', question: 'Исправить сборку или подключение?' } :
      { kind: 'development', goal: 'Исправить сборку VPN', criteria: ['Сборка проходит'], stages: [{ title: 'Проверить сборку', after: [] }] };
    assert.equal(command.original, longIntent);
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
    cfg.agent.enabled = false;
    cfg.voice = { port: server.address().port, wake: true };
    cfg.intent = { mode: 'review' };
    await fs.writeFile(configFile, JSON.stringify(cfg));
    const audio = path.join(copy, 'тест.wav');
    await fs.writeFile(audio, sample());
    const launch = () => _electron.launch({ env: { ...process.env, LOCALAPPDATA: localAppData }, args: [copy, '--user-data-dir=' + path.join(copy, 'profile'), '--use-fake-device-for-media-stream',
      '--use-file-for-fake-audio-capture=' + audio,
      ...(process.env.LOKALAI_TEST_NO_SANDBOX === '1' ? ['--no-sandbox'] : [])] });
    app = await launch();
    const page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    await page.getByText('Чем помочь?').waitFor();
    await page.getByRole('button', { name: 'Настройки', exact: true }).click();
    await page.evaluate(() => window.SettingsCenter.choose('models'));
    await page.getByText('Профили запуска', { exact: true }).click();
    const form = page.locator('#engine-profile-form');
    await form.getByRole('button', { name: 'Новый профиль', exact: true }).click();
    await form.getByLabel('Название').fill('WSL fixture');
    await form.getByLabel('Скрипт или исполняемый файл', { exact: true }).fill('/home/user/launch-fixture');
    await form.getByLabel('Порт', { exact: true }).fill(String(server.address().port));
    await form.getByLabel('Идентификатор модели').fill('missing-model');
    await form.getByLabel('Авторизация').selectOption('legacy');
    const json = page.locator('#engine-profile-json');
    await page.getByText('Расширенный JSON', { exact: true }).click();
    const jsonBefore = JSON.parse(await json.inputValue());
    await json.fill('{\n  "name": }');
    await page.locator('#engine-json-error').getByText(/строка 2, позиция/).waitFor();
    await json.fill(JSON.stringify({ ...jsonBefore, args: ['--fixture'], env: { CUDA_VISIBLE_DEVICES: '0' } }));
    await form.getByRole('button', { name: 'Сохранить новый профиль', exact: true }).click();
    const select = page.locator('#engine-profile');
    await select.locator('option').filter({ hasText: 'WSL fixture' }).waitFor({ state: 'attached' });
    const stableId = await select.inputValue();
    assert.match(stableId, /^[a-f0-9-]{36}$/);
    await page.getByRole('button', { name: 'Применить профиль' }).click();
    await page.locator('#engine-note').getByText('Профиль применён').waitFor();
    const mismatch = await page.evaluate(() => window.api.invoke('engine:start'));
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.status.modelMismatch, 'missing-model');
    assert.match(mismatch.error, /mock-model/);
    await page.getByRole('button', { name: 'Переименовать', exact: true }).click();
    await form.getByLabel('Название').fill('WSL renamed');
    await form.getByLabel('Идентификатор модели').fill('mock-model');
    await page.locator('#engine-profile-dirty').getByText('Есть несохранённые изменения').waitFor();
    await form.getByRole('button', { name: 'Сохранить профиль', exact: true }).click();
    await select.locator('option').filter({ hasText: 'WSL renamed' }).waitFor({ state: 'attached' });
    assert.equal(await select.inputValue(), stableId);
    await page.getByRole('button', { name: 'Применить профиль' }).click();
    await page.locator('#engine-note').getByText('Профиль применён').waitFor();
    const profileSnapshot = await page.evaluate(() => window.api.invoke('engine:profiles'));
    assert.deepEqual(profileSnapshot.entries[stableId].args, ['--fixture']);
    assert.deepEqual(profileSnapshot.entries[stableId].env, { CUDA_VISIBLE_DEVICES: '0' });
    await page.getByRole('button', { name: 'Дублировать', exact: true }).click();
    await form.getByRole('button', { name: 'Сохранить новый профиль', exact: true }).click();
    await select.locator('option').filter({ hasText: 'WSL renamed (копия)' }).waitFor({ state: 'attached' });
    await page.getByRole('button', { name: 'Удалить', exact: true }).click();
    await page.getByRole('button', { name: 'Удалить профиль', exact: true }).click();
    await select.locator('option').filter({ hasText: 'WSL renamed (копия)' }).waitFor({ state: 'detached' });
    assert.equal(await select.inputValue(), stableId);
    const profileFile = path.join(fixture, 'profile-export.json');
    await app.evaluate(({ dialog }, file) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }, profileFile);
    const exported = await page.evaluate((id) => window.api.invoke('engine:profiles', { action: 'export', id }), stableId);
    assert.equal(exported.ok, true);
    const exportedText = await fs.readFile(profileFile, 'utf8');
    assert.doesNotMatch(exportedText, /electron-fixture|apiKey|credentials/);
    const preview = await page.evaluate(() => window.api.invoke('engine:profiles', { action: 'import' }));
    assert.equal(preview.imported.name, 'WSL renamed');
    const imported = await page.evaluate((profile) => window.api.invoke('engine:profiles', {
      action: 'import-profile', profile: { ...profile, name: 'WSL imported' },
    }), preview.imported);
    assert.notEqual(imported.id, stableId);
    assert.deepEqual(imported.entries[imported.id].args, ['--fixture']);
    await page.evaluate((id) => window.api.invoke('engine:profiles', { action: 'delete', id }), imported.id);
    const data = path.join(copy, 'data');
    await fs.writeFile(path.join(data, 'supervisor-state.json'), JSON.stringify({ lastError: 'Предыдущий сбой', restarts: 2 }));
    const connection = await page.evaluate(() => window.api.invoke('engine:start'));
    assert.equal(connection.status.model, 'mock-model');
    assert.equal(connection.status.owned, false);
    assert.equal(connection.reused, true);
    assert.equal((await page.evaluate(() => window.api.invoke('engine:status'))).lastError, null);
    await page.locator('#engine-profile').selectOption({ label: 'WSL renamed' });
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
    await page.locator('#input').fill(longIntent);
    await page.locator('#btn-send').click();
    await page.getByText('Исправить сборку или подключение?').waitFor();
    await page.locator('#input').fill('Сборку');
    await page.locator('#btn-send').click();
    await page.getByRole('button', { name: 'Запустить по заданию' }).waitFor();
    assert.match(await page.locator('#intent-spec').inputValue(), /Исправить сборку VPN/);
    const draft = await page.evaluate(() => window.api.invoke('intent:compile', { action: 'restore' }));
    assert.equal(draft.draft.answers.length, 1);
    assert.equal(intentRequests, 2);

    await page.getByRole('button', { name: 'Настройки', exact: true }).click();
    await page.evaluate(() => window.SettingsCenter.choose('autonomy'));
    const intentForm = page.locator('#intent-settings');
    await intentForm.getByLabel('Подготовка ТЗ для сложных задач').selectOption('direct');
    await intentForm.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await page.locator('#intent-spec').waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Чаты', exact: true }).click();

    // Reproduce a live GUI with a cached key after the server key has changed.
    expectedKey = 'rotated-electron-fixture';
    await page.locator('#input').fill('Привет');
    await page.locator('#btn-send').click();
    await page.getByText('HTTP 401: llama-server отклонил API-ключ.', { exact: false }).first().waitFor();
    const before = await page.evaluate(() => window.api.invoke('engine:auth-diagnostics'));
    assert.equal(before.managed, process.platform === 'win32');
    assert.ok(before.authenticatedRequests.some((entry) => entry.route === '/v1/chat/completions' &&
      entry.target === 'local-engine' && entry.authorization && entry.status === 401));
    const updated = JSON.parse(await fs.readFile(configFile, 'utf8'));
    updated.engine.apiKey = expectedKey;
    await fs.writeFile(configFile + '.next', JSON.stringify(updated));
    await fs.rename(configFile + '.next', configFile);
    await page.locator('#input').fill('Как дела?');
    await page.locator('#btn-send').click();
    await page.getByText('Ответ из защищённого чата', { exact: true }).waitFor();
    const after = await page.evaluate(() => window.api.invoke('engine:auth-diagnostics'));
    assert.ok(after.authenticatedRequests.some((entry) => entry.route === '/v1/chat/completions' &&
      entry.target === 'local-engine' && entry.authorization && entry.status === 200));
    assert.doesNotMatch(JSON.stringify(after), /electron-fixture/);
    assert.equal((await page.evaluate(() => window.api.invoke('engine:check'))).status.model, 'mock-model');
    const lengths = [4001, 10000, 50000, 100000];
    const prefix = 'Объясни журнал сборки:\n';
    const suffix = '\nконец';
    const longMessages = lengths.map((size) => prefix + 'x'.repeat(size - prefix.length - suffix.length) + suffix);
    assert.deepEqual(longMessages.map((message) => message.length), lengths);
    for (const [index, message] of longMessages.entries()) {
      await page.locator('#input').fill(message);
      assert.match((await page.locator('#message-size').textContent()).replace(/\D/g, ''), new RegExp('^' + lengths[index]));
      await page.locator('#btn-send').click();
      await page.waitForFunction(async (length) => {
        const { history } = await window.api.invoke('app:ready');
        return history.some(({ role, content }) => role === 'user' && content.length === length);
      }, lengths[index]);
      await page.locator('#btn-abort').waitFor({ state: 'hidden' });
      assert.equal(receivedChat.at(-1), message);
    }
    const beforeRestart = await page.evaluate(() => window.api.invoke('app:ready'));
    const persisted = beforeRestart.history.filter(({ role, content }) => role === 'user' && content.startsWith('Объясни журнал сборки:'));
    assert.deepEqual(persisted.map(({ content }) => content), longMessages);
    if (process.platform === 'win32') {
      await page.getByRole('button', { name: 'Настройки', exact: true }).click();
      await page.evaluate(() => window.SettingsCenter.choose('models'));
      const profiles = page.getByText('Профили запуска', { exact: true });
      if (!await profiles.evaluate((element) => element.parentElement.open)) await profiles.click();
      await page.locator('#engine-profile').selectOption({ label: 'WSL renamed' });
      await form.getByLabel('Авторизация').selectOption('profile');
      await form.getByLabel('API-ключ профиля').fill(expectedKey);
      await form.getByRole('button', { name: 'Сохранить авторизацию' }).click();
      await page.locator('#engine-note').getByText('Настройки профиля сохранены').waitFor();
      assert.doesNotMatch(await fs.readFile(configFile, 'utf8'), /rotated-electron-fixture/);
    }
    await app.close();
    app = await launch();
    const reopened = await app.firstWindow();
    await reopened.getByText('Чем помочь?').waitFor({ state: 'hidden' });
    assert.equal((await reopened.evaluate(() => window.api.invoke('engine:check'))).status.model, 'mock-model');
    const restoredProfile = await reopened.evaluate(() => window.api.invoke('engine:profiles'));
    assert.equal(restoredProfile.active, stableId);
    assert.equal(restoredProfile.entries[stableId].name, 'WSL renamed');
    assert.deepEqual(restoredProfile.entries[stableId].args, ['--fixture']);
    const restored = await reopened.evaluate(() => window.api.invoke('app:ready'));
    assert.deepEqual(restored.history.filter(({ role, content }) => role === 'user' && content.startsWith('Объясни журнал сборки:'))
      .map(({ content }) => content), longMessages);
    console.log('SETTINGS-VOICE-ELECTRON PASS (искусственный аудиосигнал, ответы STT и LLM имитируются)');
  } finally {
    await app?.close();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(fixture, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
