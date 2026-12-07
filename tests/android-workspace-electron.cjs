'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { realpathSync } = require('node:fs');
const http = require('node:http');
const { once } = require('node:events');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright');

async function main() {
  const checkout = path.resolve(__dirname, '..');
  const fixture = await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()), 'lokalai-android-workspace-'));
  const localAppData = path.join(fixture, 'LocalAppData');
  const appRoot = path.join(localAppData, 'LokalAI', 'app');
  const project = path.join(fixture, 'Android проект с пробелами');
  const sdk = path.join(fixture, 'Android SDK');
  const jdk = path.join(fixture, 'Java SDK');
  const win = process.platform === 'win32';
  const suffix = win ? '.exe' : '';
  const env = { ...process.env, LOCALAPPDATA: localAppData, ANDROID_SDK_ROOT: sdk, JAVA_HOME: jdk };
  const writes = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/health') return res.end('{"status":"ok"}');
    if (req.url === '/v1/models') return res.end('{"data":[{"id":"fixture"}]}');
    if (req.url === '/props') return res.end('{"default_generation_settings":{"n_ctx":32768}}');
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks));
    const action = input.tools && !input.messages.some(({ role }) => role === 'tool');
    const delta = input.tools ? action ? { tool_calls: [{ index: 0, id: 'write', type: 'function', function: {
      name: 'fs.write', arguments: JSON.stringify({ path: 'Sample.kt', content: 'class Sample' }),
    } }] } : { content: 'Этап завершён' } : { content: JSON.stringify({ tasks: [{
      id: 'kotlin', title: 'Добавь класс', goal: 'Запиши Kotlin-класс', priority: 3, model: 'local',
      dependencies: [], files: ['Sample.kt'], artifacts: ['Sample.kt'],
      criteria: [{ type: 'changed', path: 'Sample.kt' }],
    }] }) };
    if (action) writes.push(action);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: action ? 'tool_calls' : 'stop' }] }) +
      '\n\ndata: [DONE]\n\n');
  });
  let app;
  const launch = () => _electron.launch({ env, args: [appRoot, '--user-data-dir=' + path.join(fixture, 'profile'),
    ...(process.env.LOKALAI_TEST_NO_SANDBOX === '1' ? ['--no-sandbox'] : [])] });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await fs.mkdir(appRoot, { recursive: true });
    await Promise.all(['core', 'main', 'renderer', 'telegram', 'config', 'package.json'].map((file) =>
      fs.cp(path.join(checkout, file), path.join(appRoot, file), { recursive: true })));
    await fs.symlink(path.join(checkout, 'node_modules'), path.join(appRoot, 'node_modules'), 'junction');
    for (const dir of [path.join(project, 'gradle', 'wrapper'), path.join(sdk, 'platform-tools'), path.join(jdk, 'bin')]) {
      await fs.mkdir(dir, { recursive: true });
    }
    await Promise.all([
      fs.writeFile(path.join(project, 'gradle/wrapper/gradle-wrapper.jar'), 'fixture'),
      fs.writeFile(path.join(project, 'gradle/wrapper/gradle-wrapper.properties'), 'fixture'),
      fs.writeFile(path.join(sdk, 'platform-tools', 'adb' + suffix), 'fixture'),
      fs.writeFile(path.join(jdk, 'bin', 'java' + suffix), 'fixture'),
      fs.writeFile(path.join(project, win ? 'gradlew.bat' : 'gradlew'), win ?
        '@echo off\r\necho %*>"gradle-invoked.txt"\r\nexit /b 0\r\n' :
        '#!/bin/sh\nprintf "%s\\n" "$*" > gradle-invoked.txt\n', { mode: 0o700 }),
    ]);
    const configFile = path.join(appRoot, 'config', 'config.json');
    const config = JSON.parse(await fs.readFile(configFile, 'utf8'));
    Object.assign(config.engine, { autoStart: false, port: server.address().port, modelId: 'fixture' });
    config.orchestration = { mode: 'autonomous' };
    await fs.writeFile(configFile, JSON.stringify(config));
    app = await launch();
    const window = await app.firstWindow();
    await window.getByText('Чем помочь?').waitFor();
    const added = await window.evaluate((root) => window.api.invoke('project:permissions', { action: 'add', root }), project);
    assert.equal(added.active, null);
    const { id } = added.projects[0];
    assert.equal(added.projects[0].available, true);
    async function openSettings(page) {
      await page.getByRole('button', { name: 'Настройки', exact: true }).click();
      await page.evaluate(() => window.SettingsCenter.choose('projects'));
      await page.getByRole('button', { name: 'Рабочие директории', exact: true }).click();
      const card = page.locator('#project-permission-list form');
      const panel = card.getByText('Разрешения Android', { exact: true });
      if (!await panel.evaluate((element) => element.parentElement.open)) await panel.click();
      return card;
    }
    const card = await openSettings(window);
    await card.getByLabel('Изолированный эмулятор').check();
    await card.getByRole('button', { name: 'Сохранить настройки эмулятора' }).click();
    await window.getByText(/Для изолированного эмулятора укажите ID Docker-образа/).waitFor();
    await card.getByLabel('Локальный Gradle с подтверждением').uncheck();
    await card.getByLabel('Локальный Gradle с подтверждением').check();
    await card.getByLabel('Экспорт APK в проект').check();
    await card.getByLabel('Установка на физическое устройство с подтверждением').check();
    await card.getByRole('button', { name: 'Сохранить локальные разрешения Android' }).click();
    await window.getByText('Разрешения Android сохранены', { exact: true }).waitFor();
    const policyFile = path.join(appRoot, 'data', 'workspace-permissions.json');
    const beforeRefresh = await fs.readFile(policyFile, 'utf8');
    assert.deepEqual(JSON.parse(beforeRefresh).projects[id].androidPolicy,
      { localGradle: true, physicalInstall: true, exportApk: true });
    await window.getByRole('button', { name: 'Проверить доступность', exact: true }).click();
    await window.getByText('Разрешения Android сохранены', { exact: true }).waitFor({ state: 'hidden' });
    assert.equal(await fs.readFile(policyFile, 'utf8'), beforeRefresh);
    assert.equal(await card.getByLabel('Экспорт APK в проект').isChecked(), true);
    assert.equal(await card.getByLabel('Установка на физическое устройство с подтверждением').isChecked(), true);
    assert.equal(await card.getByLabel('Изолированный эмулятор').isChecked(), true); // Unsaved Docker draft survives the read.
    await window.getByRole('button', { name: 'Чаты', exact: true }).click();
    const reopenedSettings = await openSettings(window);
    assert.equal(await reopenedSettings.getByLabel('Экспорт APK в проект').isChecked(), true);
    assert.equal(await reopenedSettings.getByLabel('Изолированный эмулятор').isChecked(), true);
    const binding = await window.evaluate(async (id) => {
      await window.api.invoke('project:permissions', { action: 'save', id, permissions: { read: true, list: true, create: true, edit: true, terminal: true } });
      return window.api.invoke('project:permissions', { action: 'bind', id });
    }, id);
    assert.equal(binding.active, id);
    await window.getByRole('button', { name: 'План проекта', exact: true }).click();
    await window.getByLabel('Команда для критерия «тест»').fill('lokalai-android-local apk');
    await window.getByRole('button', { name: 'Сохранить настройки проекта' }).click();
    await window.getByText('Настройки сохранены', { exact: true }).waitFor();
    assert.equal(JSON.parse(await fs.readFile(configFile, 'utf8')).orchestration.testCommand, 'lokalai-android-local apk');
    await app.close();
    app = await launch();
    await app.evaluate(({ dialog }) => {
      globalThis.gradleConfirmations = [];
      dialog.showMessageBox = async (_window, options) => {
        if (options.message === 'android.local_gradle') globalThis.gradleConfirmations.push(options.detail);
        return { response: options.message === 'android.local_gradle' && globalThis.gradleConfirmations.length === 1 ? 0 : 1 };
      };
    });
    const reopened = await app.firstWindow();
    const retained = await reopened.evaluate(() => window.api.invoke('project:permissions'));
    assert.equal(retained.active, id);
    assert.deepEqual(retained.projects[0].androidPolicy, { localGradle: true, physicalInstall: true, exportApk: true });
    const persistedSettings = await reopened.evaluate(() => window.api.invoke('project:settings'));
    assert.equal(persistedSettings.settings.testCommand, 'lokalai-android-local apk');
    const retainedCard = await openSettings(reopened);
    assert.equal(await retainedCard.getByLabel('Экспорт APK в проект').isChecked(), true);
    assert.equal(await retainedCard.getByLabel('Изолированный эмулятор').isChecked(), false);
    const response = await reopened.evaluate(() => window.api.invoke('chat:send', {
      messages: [{ role: 'user', content: 'Реализуй Android приложение и собери APK' }], intentKind: 'development',
    }));
    assert.equal(response.projectPlan, true);
    assert.equal(response.ok, false);
    await assert.rejects(fs.access(path.join(project, 'gradle-invoked.txt')), { code: 'ENOENT' });
    assert.equal(writes.length, 1);
    const completed = await reopened.evaluate(() => window.api.invoke('project:control', { action: 'resume' }));
    assert.equal(completed.ok, true, completed.error);
    assert.match(await fs.readFile(path.join(project, 'gradle-invoked.txt'), 'utf8'), /--offline --no-daemon assembleDebug/);
    const confirmed = await app.evaluate(() => globalThis.gradleConfirmations);
    assert.equal(confirmed.length, 2);
    assert.match(confirmed[1], win ? /gradlew\.bat --offline/ : /\.\/gradlew --offline/);
    assert.equal(writes.length, 1);
    console.log('ANDROID WORKSPACE ELECTRON PASS');
  } finally {
    await app?.close();
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await fs.rm(fixture, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
