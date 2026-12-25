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
  const copy = await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()), 'lokalai-orchestration-electron-'));
  const root = path.resolve(__dirname, '..');
  const sent = [];
  const started=Date.now();
  const approvalGoal = 'Исправь файл при недоступном окне подтверждения';
  const androidGoal = 'Собери APK проекта NarodnyVPN и подготовь независимый отчёт';
  const waitingGoal = 'Измени файл без доступного окна и сохрани контрольную точку';
  let approvalRequests = 0;
  let rejectPlan = false;
  const writes = [];
  const planning = [];
  const release = Promise.withResolvers();
  const fallbackGoal = 'Заверши разработку проекта лекций с ограниченными правами';
  const workspaceRoot = path.join(copy, 'Проект LectureNotes');
  const firstFile = 'исходники/ocr.txt';
  const goal = 'Заверши разработку приложения для создания конспектов лекций';
  const tasks = ['ocr', 'export'].map((id, i) => ({
    id, title: 'Проверяемый этап ' + id, goal: 'Запиши результат ' + id, priority: 3, weight: i === 0 ? 1 : 3, model: 'local',
    dependencies: i ? ['ocr'] : [], files: [id + '.txt'], artifacts: [id + '.txt'],
    criteria: [{ type: 'changed', path: id + '.txt' }],
  }));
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
    sent.push(msg);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    let delta, finish;
    let totalTokens = 150;
    const user = msg.messages.findLast(({ role }) => role === 'user');
    if (!msg.tools && user.content.startsWith('Исправь только поле ')) {
      planning.push(user.content);
      assert.doesNotMatch(user.content, /Разбей исходную цель/);
      delta = { content: JSON.stringify({ field:'tasks[0].criteria[0].path',
        value:user.content.includes(fallbackGoal) ? 'исходники/запрещено.txt' : firstFile }) };
      finish = 'stop';
    } else if (!msg.tools && user.content.includes('Разбей исходную цель')) {
      planning.push(user.content);
      const broken = user.content.includes(fallbackGoal) || planning.length === 1;
      const first = { ...tasks[0], files: [path.join(workspaceRoot, 'исходники', 'ocr.txt')], artifacts: [firstFile],
        criteria: [{ type: 'changed', path: broken ? 'исходники/другой.txt' : 'исходники\\ocr.txt' }] };
      delta = { content: rejectPlan ? '{"token":"DO_NOT_COPY_THIS_SECRET",' : JSON.stringify({ tasks: [user.content.includes('Проект: LectureNotes\n') ? tasks[0] : first, tasks[1]], decisions: ['Один формат файла'] }) };
      if (user.content.includes(androidGoal)) delta = { content: JSON.stringify({ tasks: [
        { ...tasks[0], title: 'Собери APK Android', goal: 'Запусти Android Gradle', criteria: [...tasks[0].criteria, { type: 'test' }] },
        { ...tasks[1], dependencies: [] },
      ] }) };
      finish = 'stop';
    } else if (user.content.startsWith(fallbackGoal)) {
      if (!msg.messages.some(m => m.role === 'tool')) {
        delta = { tool_calls: [{ index: 0, id: 'fallback-read', type: 'function', function: {
          name: 'fs.read', arguments: JSON.stringify({ path: 'does-not-exist.txt' }),
        } }] };
        finish = 'tool_calls';
      } else {
        await release.promise;
        delta = { content: 'Готово' };
        finish = 'stop';
      }
    } else if (user.content === waitingGoal) {
      const n = msg.messages.filter(({ role }) => role === 'tool').length;
      delta = { tool_calls: [{ index: 0, id: 'waiting-' + n, type: 'function', function: {
        name: 'terminal.run', arguments: JSON.stringify({ cmd: 'python.exe -c "print(2)"' }),
      } }] };
      finish = 'tool_calls';
    } else if (user.content === approvalGoal) {
      const n = ++approvalRequests;
      const tool = n < 18 ? ['fs.read', { path: 'probe-' + n + '.txt' }] :
        n === 18 ? ['terminal.run', { cmd: 'python.exe -c "print(1)"' }] :
        n === 19 ? ['fs.edit', { path: 'probe-1.txt', before: 'probe 1', after: 'исправлено' }] : null;
      delta = tool ? { tool_calls: [{ index: 0, id: 'approval-' + n, type: 'function', function: {
        name: tool[0], arguments: JSON.stringify(tool[1]),
      } }] } : { content: 'Исправлено без терминала' };
      finish = tool ? 'tool_calls' : 'stop';
    } else {
      let input;
      try { input = JSON.parse(user.content); } catch { /* ordinary chat */ }
      if (input?.task && !msg.messages.some(({ role }) => role === 'tool')) {
        const { id } = input.task;
        writes.push(id);
        delta = { tool_calls: [{ index: 0, id, type: 'function', function: { name: 'fs.write',
          arguments: JSON.stringify({ path: id === 'ocr' ? input.task.artifacts[0] : id + '.txt', content: 'Готов ' + id }) } }] };
        finish = 'tool_calls';
      } else {
        if (input?.task?.id === 'ocr' && writes.length === 1) totalTokens = 29549;
        delta = { content: input?.task?.id === 'export' ?
          '## Отчёт экспорта\n\n- Итоговая строка\n\n| Колонка |\n| --- |\n| Значение |\n\n<iframe src="https://invalid.example"></iframe>' : 'Готово' };
        finish = 'stop';
      }
    }
    res.end('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: finish }],
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: totalTokens } }) + '\n\ndata: [DONE]\n\n');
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
    cfg.app.version = '0.2.0'; // Old installations preserve their saved config.
    cfg.intent = {mode:'direct'}; // Test the planner independently of brief compilation.
    Object.assign(cfg.engine, { autoStart: false, mode: 'llama', port: server.address().port, modelId: 'mock-model' });
    await fs.writeFile(configFile, JSON.stringify(cfg));
    await fs.mkdir(workspaceRoot, { recursive: true });
    let page;
    async function launch(restoring=false) {
      app = await _electron.launch({
        args: [copy, '--user-data-dir=' + path.join(copy, 'profile'),
          ...(process.env.LOKALAI_TEST_NO_SANDBOX === '1' ? ['--no-sandbox'] : [])],
      });
      page = await app.firstWindow();
      page.setDefaultTimeout(10000);
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); });
      if (!restoring) await page.getByText('Чем помочь?').waitFor();
      await page.waitForFunction(() => document.querySelector('#app-version').textContent === 'v0.4.0-rc.1');
    }
    await launch();
    const permissions = await page.evaluate((root) => window.api.invoke('project:permissions', { action: 'add', root, activate: true }), workspaceRoot);
    assert.ok(permissions.ok);
    const workspaceId = permissions.active;
    await page.evaluate((id) => window.api.invoke('project:permissions', {
      action: 'save', id, permissions: { read: true, list: true, create: true, edit: true },
    }), workspaceId);
    await page.getByRole('button', { name: 'План проекта', exact: true }).click();
    await page.locator('#background-execution').uncheck();
    await page.getByLabel('Ограничения проекта', { exact: true }).fill('Сохраняй данные локально.');
    await page.getByText('Бюджеты и запуск', { exact: true }).click();
    const budget = page.getByLabel('Общий бюджет локальных токенов проекта');
    assert.equal(await budget.inputValue(), '1000000');
    await budget.fill('30000');
    await page.getByRole('button', { name: 'Сохранить настройки проекта' }).click();
    await page.getByText('Настройки сохранены').waitFor();
    await page.getByRole('button', { name: 'Чаты', exact: true }).click();
    await page.locator('#thinking-level').selectOption('fast');
    await page.locator('#input').fill(goal);
    await page.locator('#btn-send').click();
    await page.getByRole('button', { name: 'План проекта', exact: true }).click();
    await page.getByText(/Заблокирован · 1 из 2 этапов/).waitFor();
    assert.deepEqual(writes, ['ocr']);
    await page.getByRole('button', { name: 'Прогресс', exact: true }).click();
    await page.locator('#task-progress-panel .task-progress-number').filter({ hasText: /^25%$/ }).waitFor();
    assert.equal(await page.locator('#chat-task-progress progress').getAttribute('value'), '25');
    await page.locator('#task-progress-panel').getByText('Этапы и проверки').click();
    await page.locator('#task-progress-panel summary').filter({ hasText: 'Проверяемый этап ocr' }).click();
    await page.locator('#task-progress-panel').getByText(/✓ Файл изменён/).waitFor();
    assert.match(await page.locator('#orchestration-budget').innerText(), /остаток 1/);
    const originalPlan = (await page.evaluate(() => window.api.invoke('project:plan'))).run;
    if (process.env.LOKALAI_RESTART_TEST) {
      const exited = once(app.process(),'exit');
      await page.evaluate(()=>{void window.api.invoke('app:quit');}).catch(()=>{});
      await exited;
      await launch(true);
      await page.evaluate(id=>window.api.invoke('conversations:open',id),originalPlan.convId);
      const restored = (await page.evaluate(()=>window.api.invoke('project:plan'))).run;
      assert.equal(restored.id, originalPlan.id);
      assert.equal(restored.localTokens, originalPlan.localTokens);
      assert.deepEqual(restored.tasks[0].checkpoint, originalPlan.tasks[0].checkpoint);
      await page.getByRole('button', {name:'План проекта',exact:true}).click();
    }
    const other = path.join(copy, 'Другой проект');
    await fs.mkdir(other);
    await page.evaluate(root => window.api.invoke('project:permissions', { action: 'add', root, activate: true }), other);
    const progress = () => page.evaluate(async () => (await window.api.invoke('project:progress')).current);
    assert.match((await progress()).workspaceWarning, /другая папка/);
    await page.evaluate(id => window.api.invoke('project:permissions', { action: 'bind', id }), workspaceId);
    assert.equal((await progress()).workspaceWarning, undefined);
    assert.equal((await progress()).percent, 25);
    const chat = content => page.evaluate(content => window.api.invoke('chat:send', {
      requestId: crypto.randomUUID(), messages: [{ role: 'user', content }],
    }), content);
    assert.equal((await chat('Что такое OCR?')).ok, true);
    assert.equal(sent.at(-1).tools, undefined);
    assert.deepEqual((await page.evaluate(() => window.api.invoke('project:plan'))).run, originalPlan);
    const clarification = 'Добавь уточнение к отчёту экспорта';
    assert.equal((await chat(clarification)).ok, true);
    const stale = await page.evaluate(({convId,id,runtimeRevision}) => window.api.invoke('project:control', {
      action:'resume', expected:{convId,id,runtimeRevision},
    }),originalPlan);
    assert.equal(stale.diagnostic.code,'STALE_RUNTIME');
    assert.equal((await chat('Продолжи')).projectPlan, true);
    const retryBlocked = await page.evaluate(() => window.api.invoke('agent:continue'));
    assert.equal(retryBlocked.projectPlan, true);
    assert.deepEqual(writes, ['ocr']);
    assert.equal((await page.evaluate(() => window.api.invoke('project:plan'))).run.status, 'blocked');
    await page.getByLabel('Новый бюджет текущего плана').fill('40000');
    await page.getByRole('button', { name: 'Увеличить бюджет' }).click();
    await page.getByText(/Приостановлен · 1 из 2 этапов/).waitFor();
    await page.getByRole('button', { name: 'Продолжить план' }).click();
    await page.getByText(/Завершён · 2 из 2 этапов/).waitFor();
    const resumedPlan = (await page.evaluate(() => window.api.invoke('project:plan'))).run;
    assert.equal(resumedPlan.id, originalPlan.id);
    if (process.env.LOKALAI_RESTART_TEST) {
      assert.deepEqual(writes,['ocr','export']);
      assert.equal(await fs.readFile(path.join(workspaceRoot,firstFile),'utf8'),'Готов ocr');
      assert.equal(await fs.readFile(path.join(workspaceRoot,'export.txt'),'utf8'),'Готов export');
      console.log('RESTART PASS',JSON.stringify({requests:sent.length,ms:Date.now()-started,retries:planning.length-1,writes}));
      return;
    }
    assert.equal(resumedPlan.updates[0].text, clarification);
    assert.equal(resumedPlan.tasks[0].attempts, 1);
    assert.ok(resumedPlan.tasks[1].checkpoint.some(check => check.type === 'write'));

    const stageReport = page.locator('.project-stage .markdown').filter({ hasText: 'Отчёт экспорта' });
    await stageReport.getByRole('heading', { name: 'Отчёт экспорта' }).waitFor();
    assert.equal(await stageReport.locator('li').textContent(), 'Итоговая строка');
    assert.equal(await stageReport.locator('td').textContent(), 'Значение');
    assert.equal(await stageReport.locator('iframe').count(), 0);
    assert.deepEqual(writes, ['ocr', 'export']);
    await page.locator('#task-progress-panel .task-progress-number').filter({ hasText: /^100%$/ }).waitFor();
    assert.equal(await page.locator('#chat-task-progress progress').getAttribute('value'), '100');
    const recovered = await page.evaluate(async (goal) => {
      const { run } = await window.api.invoke('project:plan');
      return window.api.invoke('chat:send', { requestId: run.submissionId, messages: [{ role: 'user', content: goal }] });
    }, goal);
    assert.equal(recovered.recovered, true);
    assert.deepEqual(writes, ['ocr', 'export']);
    assert.equal(await fs.readFile(path.join(workspaceRoot, firstFile), 'utf8'), 'Готов ocr');
    assert.equal(await fs.readFile(path.join(workspaceRoot, 'export.txt'), 'utf8'), 'Готов export');
    const exportRequest = sent.find(({ messages }) => messages.some(({ content }) => content.includes('"id":"export"') &&
      content.startsWith('{') && content.includes('Сохраняй данные локально.')));
    const input = JSON.parse(exportRequest.messages.find(({ role }) => role === 'user').content);
    assert.deepEqual(input.dependencies.map(({ id }) => id), ['ocr']);
    assert.equal(input.updates[0].text, clarification);
    assert.equal(exportRequest.messages.some(({ role }) => role === 'tool'), false);
    assert.equal(exportRequest.chat_template_kwargs, undefined, 'unknown template must not get unsupported flags');
    assert.equal(planning.length, 2);
    assert.match(planning[1], /tasks\[0\]\.criteria\[0\]\.path/);
    await page.getByText('Ответы планировщика и ошибки проверки', { exact: true }).click();
    await page.getByText('Попытка 1 · local', { exact: true }).click();
    await page.getByText(/Критерий вне области этапа ocr/).waitFor();
    assert.match(await page.getByLabel('Ответ планировщика, попытка 1').inputValue(), /другой/);
    await page.getByRole('button', { name: 'Новый чат', exact: true }).click();
    await page.evaluate(async (id) => {
      await window.api.invoke('project:permissions', { action: 'bind', id });
      await window.api.invoke('project:permissions', { action: 'save', id, permissions: { read: true, list: true } });
      await window.api.invoke('project:settings', { mode: 'auto' });
    }, workspaceId);
    const pending = chat(fallbackGoal);
    let live;
    try {
      await page.waitForFunction(async () => {
        const { current } = await window.api.invoke('project:progress');
        return current?.executor === 'agent' && current.calls >= 1 && current.activity?.kind === 'generation';
      });
      live = await progress();
      assert.equal(live.status, 'running');
      assert.equal(live.percent, null);
      const during = await page.evaluate(() => window.api.invoke('project:plan'));
      assert.equal(during.run.id, live.id);
      assert.equal(during.run.status, live.status);
      assert.equal(during.run.diagnostic, undefined);
      await page.locator('#chat-task-progress').filter({ hasText: /Выполняется/ }).waitFor({ state: 'attached' });
      assert.doesNotMatch(await page.locator('#chat-task-progress').textContent(), /Ошибка|0%/);
    } finally { release.resolve(); }
    const result = await pending;
    assert.equal((await progress()).id, live.id);
    assert.equal((await progress()).status, 'answered');
    assert.equal(result.projectFallback, true);
    assert.equal(result.ok, true);
    assert.equal(planning.length, 4);
    const fallback = sent.at(-1);
    assert.ok(fallback.tools.some((tool) => tool.function.name === 'fs.read'));
    assert.ok(!fallback.tools.some((tool) => tool.function.name.startsWith('delegate.')));
    assert.match(fallback.messages[0].content, /Разрешения проекта: read, list/);
    const failed = await page.evaluate(() => window.api.invoke('project:plan'));
    assert.equal(failed.run.tasks.length, 0);
    assert.equal(failed.run.planningAttempts.length, 2);
    await page.getByRole('button', { name: 'План проекта', exact: true }).click();
    await page.getByText(/Этапы не запускались/).waitFor();
    assert.doesNotMatch(await page.locator('#orchestration-progress').innerText(), /0 из 0/);
    await page.locator('#background-execution').uncheck();
    await page.getByRole('button', { name: 'Сохранить настройки проекта' }).click();
    await page.waitForFunction(async () => (await window.api.invoke('project:settings')).settings.mode === 'auto');
    await page.getByRole('button', { name: 'Чаты', exact: true }).click();
    const planned = sent.filter(({ messages }) => messages[0].content.includes('Разбей исходную цель')).length;
    await page.locator('#input').fill('Что такое OCR?');
    await page.locator('#btn-send').click();
    await page.locator('.msg.assistant').getByText('Готово', { exact: true }).last().waitFor();
    assert.equal(sent.filter(({ messages }) => messages[0].content.includes('Разбей исходную цель')).length, planned);
    // Actual Workspace Manager binding, with no legacy data/projects entry.
    const managed = path.join(copy, 'managed', 'LectureNotes');
    await fs.mkdir(managed, { recursive: true });
    await page.locator('#btn-conv-new').click();
      await page.locator('#btn-send').waitFor({state:'attached'});
    const bound = await page.evaluate(async (root) => {
      const result = await window.api.invoke('project:permissions', { action: 'add', root, activate: true });
      if (!result.ok) return result;
      await window.api.invoke('project:permissions', { action: 'save', id: result.active,
        permissions: { list: true, read: true, create: true, edit: true } });
      return window.api.invoke('project:settings', { mode: 'project', project: '', attempts: 1 });
    }, managed);
    assert.equal(bound.ok, true);
    assert.equal(bound.workspace, managed);
    rejectPlan = true;
    const before = sent.length;
    await page.locator('#input').fill(goal);
    await page.locator('#btn-send').click();
    await page.waitForFunction(() => document.querySelector('#chat-meta').textContent.includes('План модели не прошёл проверку'));
    assert.equal(sent.length, before + 1);
    assert.equal(await page.locator('#input').inputValue(), goal);
    await page.getByRole('button', { name: 'Подробнее', exact: true }).click();
    const report = JSON.parse(await page.locator('#diagnostic-report').textContent());
    assert.equal(report.phase, 'plan-validation');
    assert.equal(report.exception, 'SyntaxError');
    assert.ok(report.stack.includes('core/orchestrator.js'));
    assert.doesNotMatch(JSON.stringify(report), /DO_NOT_COPY_THIS_SECRET/);
    await page.getByRole('button', { name: 'Копировать отчёт', exact: true }).click();
    await page.getByText('Отчёт скопирован', { exact: true }).waitFor();
    assert.equal(JSON.parse(await page.evaluate(() => navigator.clipboard.readText())).id, report.id);
    rejectPlan = false;
    await page.getByRole('button', { name: 'Повторить запрос', exact: true }).click();
    await page.getByText(/Завершён · 2 из 2 этапов/).waitFor();
    assert.equal(await fs.readFile(path.join(managed, 'ocr.txt'), 'utf8'), 'Готов ocr');
    const history = await page.evaluate(() => window.api.invoke('app:ready'));
    assert.equal(history.history.filter(({ role, content }) => role === 'user' && content === goal).length, 1);
    assert.ok(history.diagnostics.some((entry) => entry.id === report.id));
    const log = await fs.readFile(path.join(copy, 'data', 'logs', 'lokalai.log'), 'utf8');
    assert.match(log, /"phase":"plan-validation"/);
    assert.doesNotMatch(log, /DO_NOT_COPY_THIS_SECRET/);

    // Remove only the test fixture directory to force an error before any model request.
    await page.getByRole('button', { name: 'Чаты', exact: true }).click();
    await fs.rename(managed, managed + '-moved');
    const beforeMissing = sent.length;
    await page.locator('#input').fill('Разработай приложение в удалённой папке');
    await page.locator('#btn-send').click();
    await page.waitForFunction(() => document.querySelector('#chat-meta').textContent.includes('Рабочая директория проекта отсутствует на диске'));
    assert.equal(sent.length, beforeMissing);
    assert.equal(await page.locator('#input').inputValue(), 'Разработай приложение в удалённой папке');
    assert.ok((await page.evaluate(() => window.api.invoke('app:ready'))).diagnostics.some(({ code }) => code === 'WORKSPACE_MISSING'));

    await page.getByRole('button', { name: 'Подробнее', exact: true }).click();
    await page.getByRole('button', { name: 'Обычный агент', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#chat-meta').textContent.startsWith('Готово'));
    assert.equal(sent.length, beforeMissing + 1);
    assert.ok(sent.at(-1).tools);

    await page.locator('#btn-conv-new').click();
      await page.locator('#btn-send').waitFor({state:'attached'});
    for (let n = 1; n <= 17; n++) await fs.writeFile(path.join(workspaceRoot, 'probe-' + n + '.txt'), 'probe ' + n);
    await page.evaluate(async (id) => {
      await window.api.invoke('project:permissions', { action: 'bind', id });
      await window.api.invoke('project:permissions', { action: 'save', id, permissions: { read: true, edit: true, terminal: true } });
      await window.api.invoke('project:settings', { mode: 'agent' });
    }, workspaceId);
    await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => { throw new Error('Native owner unavailable'); }; });
    const resumed = await page.evaluate((content) => window.api.invoke('chat:send', {
      profile: 'long', messages: [{ role: 'user', content }],
    }), approvalGoal);
    assert.equal(approvalRequests, 20, JSON.stringify(resumed));
    assert.equal(resumed.ok, true);
    assert.equal(resumed.diagnostic, undefined);
    assert.equal(resumed.content, 'Исправлено без терминала');
    const afterRefusal = sent.find(({ messages }) => messages.some(({ content }) => content.includes('"code":"APPROVAL_UNAVAILABLE"')));
    assert.ok(afterRefusal);
    const toolNames = request => request.tools.map(tool => tool.function.name).sort();
    assert.ok(toolNames(afterRefusal).includes('terminal.run'));
    assert.ok(!toolNames(exportRequest).includes('terminal.run'));
    assert.deepEqual(input.capabilities.permissions.sort(), ['create', 'edit', 'list', 'read']);
    assert.ok(!toolNames(exportRequest).includes('web.search'));
    assert.match(exportRequest.messages[0].content, /capabilities/);
    assert.match(afterRefusal.messages[0].content, /Разрешения проекта/);
    assert.equal(await fs.readFile(path.join(workspaceRoot, 'probe-1.txt'), 'utf8'), 'исправлено');
    assert.ok(!(await page.evaluate(() => window.api.invoke('app:ready'))).diagnostics.some(({ phase }) => phase === 'ipc'));

    const waiting = await page.evaluate((content) => window.api.invoke('chat:send', {
      profile: 'long', messages: [{ role: 'user', content }],
    }), waitingGoal);
    assert.equal(waiting.ok, false);
    assert.equal(waiting.resumable, true);
    assert.equal(waiting.stopReason, 'approval-required');
    assert.equal(waiting.diagnostic, undefined);
    const checkpointPath = path.join(copy, 'data', 'agent-resume', waiting.convId + '.json');
    const checkpoint = JSON.parse(await fs.readFile(checkpointPath, 'utf8'));
    assert.equal(checkpoint.reason, 'approval-required');
    assert.ok(checkpoint.runtimeId, 'У приостановленной задачи должен быть владелец');
    assert.equal(checkpoint.history.at(-1).tool_call_id, 'waiting-1');
    await page.locator('#input').fill('Привет');
    await page.locator('#btn-send').click();
    await page.waitForFunction(() => document.querySelector('#chat-meta').textContent.startsWith('Готово'));
    assert.equal(sent.at(-1).tools, undefined);
    assert.deepEqual(JSON.parse(await fs.readFile(checkpointPath, 'utf8')), checkpoint);
    // Simulate a missing compatibility mirror. The SQLite checkpoint owns the turn.
    await fs.rename(checkpointPath, checkpointPath + '.backup');
    await page.locator('#input').fill('Продолжи предыдущую задачу');
    await page.locator('#btn-send').click();
    await page.waitForFunction(() => document.querySelector('#chat-meta').textContent.startsWith('Готово'));

    await assert.rejects(fs.access(checkpointPath), { code: 'ENOENT' });
    await page.locator('#btn-conv-new').click();
      await page.locator('#btn-send').waitFor({state:'attached'});
    const vpn = path.join(copy, 'NarodnyVPN');
    await fs.mkdir(vpn);
    assert.ok(await page.evaluate(async (root) => {
      const project = await window.api.invoke('project:permissions', { action: 'add', root, activate: true });
      if (!project.ok) return false;
      const permissions = await window.api.invoke('project:permissions', {
        action: 'save', id: project.active, permissions: { read: true, list: true, terminal: true, create: true, edit: true, share: true, git: true },
      });
      await window.api.invoke('project:settings', { mode: 'agent' });
      await window.api.invoke('chat:send', {
        profile: 'long', messages: [{ role: 'user', content: 'Проверь файлы проекта через инструменты' }],
      });
      const preferences = await window.api.invoke('project:settings', { mode: 'autonomous', testCommand: 'lokalai-android-local apk' });
      return permissions.ok && preferences.ok;
    }, vpn));
    const ordinary = sent.at(-1);
    assert.ok(toolNames(ordinary).includes('terminal.run'));
    const offset = sent.length;
    await page.evaluate((content) => window.api.invoke('chat:send', {
      profile: 'long', messages: [{ role: 'user', content }],
    }), androidGoal);
    const planState = await page.evaluate(() => window.api.invoke('project:plan'));
    assert.equal(planState.run.tasks[0].attempts, 0);
    assert.equal(planState.run.tasks[0].blocker.code, 'ANDROID_LOCAL_WRAPPER');
    assert.equal(planState.run.tasks[1].status, 'done');
    const stage = sent.slice(offset).find(request => request.tools);
    for (const name of ['fs.write', 'terminal.run', 'web.search', 'web.read', 'android.gradle']) assert.ok(toolNames(stage).includes(name), name);
    assert.ok(!toolNames(stage).includes('android.local_gradle'));
    console.log(JSON.stringify({ chat: toolNames(ordinary), stage: toolNames(stage), restrictedStage: toolNames(exportRequest) }));
    assert.equal(sent.slice(offset).some(({ messages }) => messages.some(({ content }) => content.startsWith('{') &&
      content.includes('"task":{"id":"ocr"'))), false);
    await page.getByRole('button', { name: 'Прогресс', exact: true }).click();
    await page.getByText('Требуется действие пользователя', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Повторить проверку готовности', exact: true }).click();
    await page.getByText('Проверка завершена. Состояние этапов обновлено.', { exact: true }).waitFor();
    assert.equal((await page.evaluate(() => window.api.invoke('project:plan'))).run.tasks[0].attempts, 0);

    // Break the bridge for one handler to verify that rejected invokes use a separate diagnostic channel.
    await app.evaluate(({ ipcMain }) => ipcMain.removeHandler('chat:send'));
    await page.locator('#input').fill('Запрос при сбое IPC');
    await page.locator('#btn-send').click();
    await page.waitForFunction(() => document.querySelector('#chat-meta').textContent.includes('Не удалось обменяться данными'));
    assert.equal(await page.locator('#input').inputValue(), 'Запрос при сбое IPC');
    assert.ok((await page.evaluate(() => window.api.invoke('app:ready'))).diagnostics.some(({ phase }) => phase === 'ipc'));
    const reportsBefore = (await page.evaluate(() => window.api.invoke('app:ready'))).diagnostics.length;
    await page.evaluate(() => { void Promise.reject(new Error('DO_NOT_EXPORT_REJECTED_PROMISE')); });
    await page.waitForFunction(async (count) => (await window.api.invoke('app:ready')).diagnostics.length > count, reportsBefore);
    const latestLog = await fs.readFile(path.join(copy, 'data', 'logs', 'lokalai.log'), 'utf8');
    assert.doesNotMatch(latestLog, /DO_NOT_EXPORT_REJECTED_PROMISE/);
    console.log('ORCHESTRATOR-ELECTRON PASS');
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
