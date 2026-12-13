'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs/promises');
const { realpathSync } = require('node:fs');
const { createServer } = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright');

async function main() {
  const root = path.join(__dirname, '..');
  const tmpBase = (realpathSync.native || realpathSync)(os.tmpdir());
  const copy = await fs.mkdtemp(path.join(tmpBase, 'lokalai-workspace-electron-'));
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
    // Keep the mock slot large enough for the full agent tool schema.
    if (route === '/props') return send({ default_generation_settings: { n_ctx: 8192 } });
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
    const remote = call.messages.some((message) => message.content === 'Продолжи общий диалог');
    const terminal = call.messages.some((message) => message.content === 'Проверь автозапуск терминала');
    const search = call.messages.some((message) => message.content === 'Проверь поиск исходников');
    const last = call.messages.at(-1);
    if (last.content === 'Сохрани тестовую партию в локальную задачу') {
      frame({ tool_calls: [{ index: 0, id: 'dataset-save', function: { name: 'data.save',
        arguments: JSON.stringify({ dataset: 'catalogue', key: 'id', columns: ['id', 'name'],
          records: [{ id: 'only', name: 'Перед перезапуском' }] }) } }] });
    } else if (last.content === 'Прочитай сохранённый набор локальной задачи') {
      frame({ tool_calls: [{ index: 0, id: 'dataset-read', function: { name: 'data.read',
        arguments: JSON.stringify({ dataset: 'catalogue' }) } }] });
    } else if (last.tool_call_id === 'dataset-save' || last.tool_call_id === 'dataset-read') {
      frame({ content: 'Набор проверен.' });
    } else if (search && toolCalls) {
      const cmd = process.platform === 'win32' ? 'findstr /c:needle workspace-fixture.txt' : 'grep -F needle workspace-fixture.txt';
      frame({ tool_calls: [{ index: 0, id: 'terminal-search', function: {
        name: 'terminal.run', arguments: JSON.stringify({ cmd }),
      } }] });
    } else if (terminal && toolCalls) {
      frame({ tool_calls: [{ index: 0, id: 'terminal1', function: {
        name: 'terminal.run', arguments: JSON.stringify({ cmd: 'echo terminal-auto-approved', cwd: copy }),
      } }] });
    } else if (toolCalls && !remote) {
      frame({ reasoning_content: 'Сначала проверю список файлов.' });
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
    await page.getByRole('button', { name: 'Настройки', exact: true }).click();
    await page.locator('#settings-categories').getByRole('button', { name: 'Инструменты и интеграции', exact: true }).click();
    const remoteMode = page.getByLabel('Режим подключения', { exact: true });
    assert.equal(await remoteMode.inputValue(), 'off');
    await remoteMode.selectOption('client');
    await page.getByLabel('HTTPS-адрес хоста', { exact: true }).fill('https://127.0.0.1:9444');
    await page.getByRole('button', { name: 'Сохранить подключение', exact: true }).click();
    await page.getByText('Клиент настроен', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Чаты', exact: true }).click();
    await page.getByText('Remote control · https://127.0.0.1:9444', { exact: true }).waitFor();
    assert.equal(await page.locator('#attach').isDisabled(), true);
    await page.getByRole('button', { name: 'Настройки', exact: true }).click();
    await remoteMode.selectOption('off');
    await page.getByRole('button', { name: 'Сохранить подключение', exact: true }).click();
    await page.getByText('Remote control выключен', { exact: true }).waitFor();
    const browserMode = page.getByLabel('Режим', { exact: true });
    assert.equal(await browserMode.inputValue(), 'isolated');
    await browserMode.selectOption('user');
    await page.getByLabel('Подключение', { exact: true }).selectOption('port');
    await page.getByLabel('Порт на 127.0.0.1').fill('9322');
    await page.getByRole('button', { name: 'Сохранить браузер' }).click();
    await page.getByText('Настройка браузера сохранена').waitFor();
    const savedGeneration = await page.evaluate(async () => {
      const current = await window.api.invoke('generation:get');
      return window.api.invoke('generation:save', { profile: 'custom',
        custom: { ...current.settings.custom, threshold: 0, reserve: 1024, output: 768, topP: .82, cache: false } });
    });
    assert.equal(savedGeneration.ok, true);

    await page.getByRole('button', { name: 'Модели', exact: true }).click();
    const modelSettings = page.getByLabel('Настройки моделей (JSON)');
    await page.waitForFunction(() => document.querySelector('#model-settings-json').value.includes('"local"'));
    await page.getByRole('button', { name: 'Пример DeepSeek' }).click();
    const settings = JSON.parse(await modelSettings.inputValue());
    assert.equal(settings.providers[0].keyEnv, 'LOKALAI_DEEPSEEK_KEY');
    settings.workers = [{ id: 'summarizer', provider: 'deepseek', kinds: ['summarize'] }];
    await modelSettings.fill(JSON.stringify(settings));
    await page.locator('#model-settings').getByRole('button', { name: 'Сохранить' }).click();
    await page.getByText('Сохранено. LAN: Выключен').waitFor();
    await page.getByRole('button', { name: 'Инструменты', exact: true }).click();
    await page.getByRole('combobox', { name: 'Разрешение · fs.list' }).waitFor();
    const terminalPolicy = page.getByRole('combobox', { name: 'Разрешение · terminal.run' });
    assert.equal(await terminalPolicy.inputValue(), 'confirm');
    await terminalPolicy.selectOption('allow');
    await page.waitForFunction(() => document.querySelector('[data-tool-policy="terminal.run"]').dataset.saved === 'allow');
    await page.getByRole('button', { name: 'Чаты', exact: true }).click();
    await page.locator('#file-input').setInputFiles({
      name: 'fixture.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\nfixture'),
    });
    await page.getByRole('button', { name: 'Убрать fixture.pdf' }).waitFor();
    await page.locator('#generation-chat-profile').selectOption('custom');
    await page.locator('#input').fill('Покажи список файлов');
    await page.locator('#btn-send').click();
    await page.getByRole('heading', { name: 'Готово', exact: true }).waitFor();
    assert.equal(requests.length, 2);
    assert.equal(requests[0].stream, true);
    assert.equal(requests[0].max_tokens, 768);
    assert.equal(requests[0].top_p, .82);
    assert.equal(requests[0].cache_prompt, false);
    const attached = requests[0].messages.at(-1).content.match(/document-[0-9a-f-]+\.pdf/)[0];
    assert.equal(await fs.readFile(path.join(copy, 'data', 'projects', attached), 'utf8'), '%PDF-1.4\nfixture');
    assert.ok(requests[0].tools.some((tool) => tool.function.name === 'document.read'));
    assert.ok(requests[0].tools.some((tool) => tool.function.name === 'delegate.task'));
    assert.equal(requests[1].messages.at(-1).role, 'tool');
    await page.getByText('Просматриваю песочницу.').waitFor();
    assert.equal(await page.locator('.msg.assistant').count(), 2);
    await page.locator('.msg.assistant').first().locator('summary').click();
    await page.getByText('Сначала проверю список файлов.').waitFor();
    await page.locator('#activity-list').getByText('fs.list', { exact: true }).click();
    await page.getByText('Параметры', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Модель', exact: true }).click();
    await page.getByText('8 192', { exact: true }).waitFor();
    await page.locator('#task-metrics dd').filter({ hasText: /^80$/ }).waitFor();
    await page.getByRole('button', { name: 'Инструменты', exact: true }).click();
    const automatic = page.getByRole('button', { name: 'Полностью автоматический режим' });
    assert.equal(await automatic.getAttribute('aria-pressed'), 'false');
    const destructivePolicy = page.getByRole('combobox', { name: 'Разрешение · fs.delete' });
    await destructivePolicy.selectOption('allow');
    await page.waitForFunction(() => document.querySelector('[data-tool-policy="fs.delete"]').dataset.saved === 'allow');
    await automatic.click();
    await page.getByText('Включён. Разрешённые инструменты выполняются автоматически с учётом правил рабочей директории.').waitFor();
    const savedDataset = await page.evaluate(() => window.api.invoke('chat:send', {
      messages: [{ role: 'user', content: 'Сохрани тестовую партию в локальную задачу' }],
    }));
    assert.equal(savedDataset.ok, true, savedDataset.error);
    assert.match(requests.at(-1).messages.at(-1).content, /"total":1/);
    await closeApplication();
    electron = await launch();
    page = await electron.firstWindow();
    await page.getByRole('heading', { name: 'Готово', exact: true }).waitFor();
    const browserSettings = await page.evaluate(() => window.api.invoke('browser:settings'));
    assert.deepEqual(browserSettings.settings, { mode: 'user', channel: 'port', port: 9322 });
    const restoredGeneration = await page.evaluate(() => window.api.invoke('generation:get'));
    assert.equal(restoredGeneration.settings.profile, 'custom');
    assert.equal(restoredGeneration.settings.custom.output, 768);
    const restoredSettings = await page.evaluate(() => window.api.invoke('models:settings'));
    assert.deepEqual(restoredSettings.settings.workers, [{ id: 'summarizer', provider: 'deepseek', kinds: ['summarize'] }]);
    await page.getByText('Просматриваю песочницу.').waitFor();
    await page.locator('.msg.assistant').first().locator('summary').click();
    await page.getByText('Сначала проверю список файлов.').waitFor();
    await page.locator('.msg.assistant').filter({ has: page.getByRole('heading', { name: 'Готово', exact: true }) }).locator('summary').click();
    await page.getByText('Файлы уже получены.').waitFor();
    await page.locator('#activity-list').getByText('fs.list', { exact: true }).waitFor();
    const restoredDataset = await page.evaluate(() => window.api.invoke('chat:send', {
      messages: [{ role: 'user', content: 'Прочитай сохранённый набор локальной задачи' }],
    }));
    assert.equal(restoredDataset.ok, true);
    assert.match(requests.at(-1).messages.at(-1).content, /Перед перезапуском/);
    const shared = await page.evaluate(() => window.api.invoke('conversations:new'));
    const { createStore } = require(path.join(copy, 'core', 'db.js'));
    const externalStore = createStore(path.join(copy, cfg.paths.sqlite));
    try {
      externalStore.addMessage(shared.current, {
        role: 'system', content: '', meta: { kind: 'telegram-shared-boundary', owner: '123', marker: 'shared:test' },
      });
    } finally {
      externalStore.close();
    }
    const resumeDir = path.join(copy, cfg.paths.dataDir, 'agent-resume');
    await fs.mkdir(resumeDir, { recursive: true });
    await fs.writeFile(path.join(resumeDir, shared.current + '.json'), JSON.stringify({
      history: [{ role: 'user', content: 'Старая локальная задача' }],
    }));
    const remoteState = await page.evaluate((id) => window.api.invoke('conversations:open', id), shared.current);
    assert.equal(remoteState.remote, true);
    assert.equal(remoteState.resumable, false);
    assert.equal((await page.evaluate(() => window.api.invoke('agent:continue'))).ok, false);
    const reply = await page.evaluate(() => window.api.invoke('chat:send', {
      messages: [{ role: 'system', content: 'Подменённая история' }, { role: 'user', content: 'Продолжи общий диалог' }],
    }));
    assert.equal(reply.ok, true);
    assert.deepEqual(requests.at(-1).tools.map((tool) => tool.function.name), ['text_stats']);
    assert.ok(requests.at(-1).messages.every((message) => message.content !== 'Подменённая история'));
    await page.evaluate(() => window.api.invoke('conversations:new'));
    const permissions = await page.evaluate(() => window.api.invoke('workspace:tools'));
    assert.equal(permissions.find(({ name }) => name === 'terminal.run').mode, 'allow');
    assert.equal(permissions.find(({ name }) => name === 'fs.delete').mode, 'allow');
    assert.ok(permissions.some(({ name }) => name === 'delegate.task'));
    assert.equal((await page.evaluate(() => window.api.invoke('workspace:automation'))).enabled, true);
    await page.evaluate(() => window.api.invoke('workspace:policy', { name: 'terminal.run', mode: 'confirm' }));
    const terminalReply = await page.evaluate(() => window.api.invoke('chat:send', {
      messages: [{ role: 'user', content: 'Проверь автозапуск терминала' }],
    }));
    assert.equal(terminalReply.ok, true);
    assert.match(requests.at(-1).messages.at(-1).content, /terminal-auto-approved/);
    assert.ok(!terminalReply.workspace.journal.some((entry) => entry.state === 'approval'));
    await page.evaluate(async () => {
      await window.api.invoke('workspace:policy', { name: 'fs.list', mode: 'deny' });
      await window.api.invoke('conversations:new');
    });
    const deniedReply = await page.evaluate(() => window.api.invoke('chat:send', {
      messages: [{ role: 'user', content: 'Проверь запрет списка файлов' }],
    }));
    assert.ok(deniedReply.workspace.journal.some((entry) => entry.name === 'fs.list' && entry.state === 'denied'));
    await page.getByRole('button', { name: 'Инструменты', exact: true }).click();
    const restoredAutomatic = page.getByRole('button', { name: 'Полностью автоматический режим' });
    await page.getByText('Включён. Разрешённые инструменты выполняются автоматически с учётом правил рабочей директории.').waitFor();
    await restoredAutomatic.click();
    await page.getByText('Выключен. При включении', { exact: false }).waitFor();
    assert.equal((await page.evaluate(() => window.api.invoke('workspace:automation'))).enabled, false);
    assert.equal(await page.getByRole('combobox', { name: 'Разрешение · terminal.run' }).inputValue(), 'confirm');
    const projectRoot = path.join(copy, 'Проект с пробелами');
    await fs.mkdir(projectRoot);
    await fs.writeFile(path.join(projectRoot, 'workspace-fixture.txt'), 'needle in project\n');
    await page.getByRole('button', { name: 'Настройки', exact: true }).click();
    await page.locator('#settings-categories').getByRole('button', { name: 'Проекты и разрешения', exact: true }).click();
    await page.getByRole('button', { name: 'Рабочие директории', exact: true }).click();
    await page.getByLabel('Абсолютный путь').fill(projectRoot);
    await page.getByRole('button', { name: 'Добавить', exact: true }).click();
    const card = page.locator('#project-permission-list form');
    await card.getByRole('heading', { name: 'Проект с пробелами' }).waitFor();
    assert.equal(await card.getByLabel('Чтение файлов').isChecked(), true);
    assert.equal(await card.getByLabel('Редактирование').isChecked(), false);
    await card.getByLabel('Терминал', { exact: true }).check();
    await card.getByRole('button', { name: 'Сохранить права' }).click();
    await page.waitForFunction(async () => (await window.api.invoke('project:permissions')).projects[0]?.permissions.terminal === true);
    await card.getByRole('button', { name: 'Разрешить безопасные команды для этого проекта' }).click();
    await card.getByRole('button', { name: 'Отозвать доверие безопасным командам' }).waitFor();
    await page.getByRole('button', { name: 'Чаты', exact: true }).click();
    const projectSelect = page.getByLabel('Рабочая директория чата');
    await projectSelect.selectOption({ label: 'Проект с пробелами' });
    await page.waitForFunction((root) => document.querySelector('#project-chat-path').textContent === root, projectRoot);
    await page.evaluate(() => window.api.invoke('workspace:policy', { name: 'fs.list', mode: 'allow' }));
    const projectReply = await page.evaluate(() => window.api.invoke('chat:send', {
      messages: [{ role: 'user', content: 'Покажи файлы проекта' }],
    }));
    assert.equal(projectReply.ok, true);
    assert.match(requests.at(-1).messages.at(-1).content, /workspace-fixture\.txt/);
    assert.ok(!requests.at(-1).tools.some((tool) => tool.function.name.startsWith('delegate.')));
    const externalReply = await page.evaluate(() => window.api.invoke('chat:send', {
      messages: [{ role: 'user', content: '@deepseek Данные из этого проекта' }],
    }));
    assert.equal(externalReply.code, 'ACCESS_DENIED');
    const trustedSearch = await page.evaluate(() => window.api.invoke('chat:send', {
      messages: [{ role: 'user', content: 'Проверь поиск исходников' }],
    }));
    assert.equal(trustedSearch.ok, true);
    assert.match(requests.at(-1).messages.at(-1).content, /needle in project/);
    assert.ok(!trustedSearch.workspace.journal.some((entry) => entry.state === 'approval'));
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
