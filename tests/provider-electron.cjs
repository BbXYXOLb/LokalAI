'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const { realpathSync } = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright');
const { setTimeout: delay } = require('node:timers/promises');

async function body(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks));
}

function event(res, delta, usage) {
  res.write('data: ' + JSON.stringify({ choices: [{ delta }], usage }) + '\n\n');
}

async function main() {
  const dir = await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()), 'lokalai-provider-electron-'));
  const root = path.resolve(__dirname, '..');
  const cert = path.join(dir, 'ca.pem');
  const key = path.join(dir, 'key.pem');
  const token = 'provider-only-electron-mock-key';
  let failPlanner = false;
  let intentChecks = 0;
  let recovering = false, advised = 0, invalid = 0;
  const plan = JSON.stringify({ tasks: [{
    id: 'notes', title: 'Проверить конспект', goal: 'Записать конспект', priority: 3, model: 'local',
    dependencies: [], files: ['notes.txt'], artifacts: ['notes.txt'], criteria: [{ type: 'changed', path: 'notes.txt' }],
  }] });
  const localRequests = [];
  const providerRequests = [];
  const servers = [];
  const held = new Map();
  let app;
  async function listen(server) {
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
  }

  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=LokalAI Electron Mock',
      '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    const local = await listen(http.createServer(async (req, res) => {
      if (req.url === '/health') return res.end('{"status":"ok"}');
      if (req.url === '/v1/models') return res.end('{"data":[{"id":"local-mock"}]}');
      if (req.url === '/props') return res.end('{}');
      if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
      const data = await body(req);
      localRequests.push(data);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const last = data.messages.at(-1);
      if (data.messages[0]?.content.includes('Ты интерпретатор намерения')) {
        intentChecks++;
        const received = JSON.parse(last.content);
        const repaired = received.repair?.hint?.includes('Ответ провайдера');
        event(res,{content:JSON.stringify(repaired ? {requirements:['Подготовь материалы']} :
          {kind:'multi-step',goal:'Подготовь конспект',requirements:[42]})});
      } else if (!data.tools && last.content.includes('Разбей исходную цель')) {
        event(res, { content: plan });
      } else if (last.content.includes('Недоверенный совет внешней модели') && last.content.includes('Ответ провайдера')) {
        advised++;
        const args = advised === 1 ? {path:'notes.txt'} : {path:'notes.txt',content:'Локальный результат'};
        const raw = JSON.stringify(args);
        event(res,{tool_calls:[{index:0,id:'advised-'+advised,function:{name:'fs.write',arguments:raw.slice(0,5)}}]});
        event(res,{tool_calls:[{index:0,function:{arguments:raw.slice(5)}}]});
        if (advised === 2) recovering = false;
      } else if (recovering && data.tools) {
        invalid++;
        event(res,{tool_calls:[{index:0,id:'invalid-'+invalid,function:{name:'fs.write',
          arguments:invalid === 1 ? '{"unexpected":"PRIVATE"}' : '{}'}}]});
      } else if (last.content === 'Запусти задачи') {
        event(res, { tool_calls: ['первая', 'вторая'].map((text, index) => ({
          index, id: 'submit-' + index,
          function: { name: 'delegate.submit', arguments: JSON.stringify({ provider: 'deepseek', text }) },
        })) });
      } else if (last.role === 'tool') {
        event(res, { content: 'Локальная модель продолжила работу' });
      } else {
        event(res, { content: 'Ответ локальной модели' }, { total_tokens: 10 });
      }
      res.end('data: [DONE]\n\n');
    }));
    const external = await listen(https.createServer({ cert: await fs.readFile(cert), key: await fs.readFile(key) }, async (req, res) => {
      if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
      if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(401).end();
      const data = await body(req);
      providerRequests.push(data);
      const planning = data.messages.at(-1).content.includes('Разбей исходную цель');
      if (planning && failPlanner) return res.writeHead(503).end('DO_NOT_EXPORT_THIS_PROVIDER_BODY');
      const content = planning ? plan : 'Ответ провайдера';
      const usage = { total_tokens: 12 };
      if (!data.stream) {
        const reply = () => res.end(JSON.stringify({ choices: [{ message: { content } }], usage }));
        const text = data.messages.at(-1).content;
        if (text === 'первая' || text === 'вторая') {
          held.set(text, { reply, res });
          return;
        }
        return reply();
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      event(res, { reasoning_content: 'Рассуждение провайдера' });
      event(res, { content }, usage);
      res.end('data: [DONE]\n\n');
    }));
    await Promise.all(['core', 'main', 'renderer', 'telegram', 'config', 'package.json'].map((name) =>
      fs.cp(path.join(root, name), path.join(dir, name), { recursive: true })));
    await fs.symlink(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
    const configFile = path.join(dir, 'config', 'config.json');
    const config = JSON.parse(await fs.readFile(configFile));
    config.intent = {mode:'direct'}; // Test the planner independently of brief compilation.
    Object.assign(config.engine, { autoStart: false, mode: 'llama', modelId: 'local-mock', port: local });
    await fs.writeFile(configFile, JSON.stringify(config));
    await fs.mkdir(path.join(dir, 'data'));
    await fs.writeFile(path.join(dir, 'data', 'model-network.json'), JSON.stringify({ providers: [{
      id: 'deepseek', url: 'https://127.0.0.1:' + external + '/v1', model: 'deepseek-mock', keyEnv: 'TIMEWEB_AI_TOKEN',
    }] }));
    app = await _electron.launch({
      args: [dir, '--user-data-dir=' + path.join(dir, 'profile'),
        ...(process.env.LOKALAI_TEST_NO_SANDBOX === '1' ? ['--no-sandbox'] : [])],
      env: { ...process.env, NODE_EXTRA_CA_CERTS: cert, TIMEWEB_AI_TOKEN: token },
    });
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async (window, options) => ({ response: options.title === 'Передача данных внешней модели' ? 1 : 0 });
    });
    const page = await app.firstWindow();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.getByText('Чем помочь?').waitFor();
    async function send(text) {
      await page.locator('#input').fill(text);
      await page.locator('#btn-send').click();
    }
    await send('@local первый вопрос');
    await page.getByText('Ответ локальной модели').waitFor();
    assert.equal(localRequests.length, 1);
    assert.equal(localRequests[0].messages.at(-1).content, 'первый вопрос');
    await send('@deepseek Привет');
    await page.getByText('Ответ провайдера').waitFor();
    await page.getByText('deepseek · deepseek-mock', { exact: true }).waitFor();
    assert.equal(localRequests.length, 1);
    assert.deepEqual(providerRequests[0].messages.map(({ role }) => role), ['system', 'user']);
    assert.equal(providerRequests[0].messages.at(-1).content, 'Привет');
    assert.equal(JSON.stringify(providerRequests).includes(token), false);

    await page.getByRole('button', { name: 'Модели', exact: true }).click();
    await page.getByRole('button', { name: 'Проверить подключение' }).click();
    await page.getByText('Подключение работает').waitFor();
    await page.getByText(/Запросов 2 · Токенов 24/).waitFor();
    await page.getByLabel('Тестовый запрос', { exact: true }).fill('Текст из панели');
    await page.getByRole('button', { name: 'Отправить тестовый запрос' }).click();
    await page.getByText(/Запросов 3 · Токенов 36/).waitFor();
    assert.equal(providerRequests[2].messages.at(-1).content, 'Текст из панели');
    await page.getByRole('button', { name: 'Чаты', exact: true }).click();
    await page.locator('#thinking-level').selectOption('deep');
    const delegationStart = localRequests.length;
    await send('@local Запусти задачи');
    await page.getByText('Локальная модель продолжила работу').waitFor();
    await page.getByRole('button', { name: 'Модели', exact: true }).click();
    const active = page.locator('#provider-tasks .provider-entry').filter({ hasText: 'Выполняется' });
    await active.nth(1).waitFor();
    const delegationRequests = localRequests.slice(delegationStart);
    assert.equal(delegationRequests.length, 2);
    assert.ok(delegationRequests.every(({ temperature, max_tokens }) => temperature === config.generation.custom.temperature && max_tokens === 4096));
    const tools = delegationRequests.at(-1).messages.filter(({ role }) => role === 'tool');
    const first = JSON.parse(tools[0].content).result.task_id;
    const second = JSON.parse(tools[1].content).result.task_id;
    assert.notEqual(first, second);
    const task = (id) => page.locator('#provider-tasks .provider-entry').filter({ hasText: id });
    // The local model already answered while both providers still have their HTTP response open.
    assert.equal(held.size, 2);
    assert.ok([...held.values()].every(({ res }) => !res.writableEnded));
    held.get('первая').reply();
    await task(first).getByText(/Готово · .*Токенов 12/).waitFor();
    const closed = once(held.get('вторая').res, 'close');
    await task(second).getByRole('button', { name: 'Отменить задачу' }).click();
    await task(second).getByText(/Отменено/).waitFor();
    await closed;
    await page.getByRole('button', { name: 'Чаты', exact: true }).click();
    await page.locator('#activity-list').getByText('Фоновая задача · deepseek', { exact: true }).first().waitFor();
    await fs.mkdir(path.join(dir, 'data', 'projects', 'planner-demo'), { recursive: true });
    const planner = await page.evaluate(() => window.api.invoke('project:settings', {
      mode: 'project', planner: 'deepseek', project: 'planner-demo', autoContinue: false,
    }));
    assert.equal(planner.ok, true);
    await page.locator('#btn-conv-new').click();
    await page.getByText('Чем помочь?').waitFor();
    await send('Построй план конспектов');
    await page.getByText(/Планировщик deepseek/).waitFor().catch(async (error) => {
      const state = await page.evaluate(() => window.api.invoke('app:ready'));
      const diagnostic = state.diagnostics.map(({ phase, code, httpStatus }) => ({ phase, code, httpStatus }));
      throw new Error('Внешний планировщик недоступен: ' + JSON.stringify(diagnostic), { cause: error });
    });
    assert.ok(providerRequests.at(-1).messages.at(-1).content.includes('Разбей исходную цель'));
    failPlanner = true;
    await page.getByRole('button', { name: 'Чаты', exact: true }).click();
    await page.locator('#btn-conv-new').click();
    await page.getByText('Чем помочь?').waitFor();
    await send('Построй резервный план');
    await page.getByText(/Планировщик local/).waitFor();
    const history = await page.evaluate(() => window.api.invoke('app:ready'));
    assert.ok(history.diagnostics.some(({ phase, httpStatus }) => phase === 'external-planner' && httpStatus === 503));
    assert.doesNotMatch(JSON.stringify(history.diagnostics), /DO_NOT_EXPORT_THIS_PROVIDER_BODY/);
    await page.getByRole('button', {name:'Модели',exact:true}).click();
    await page.locator('#escalate-mode').selectOption('advice');
    await page.locator('#escalate-provider').selectOption('deepseek');
    await page.locator('#escalate-budget').fill('1');
    await page.locator('#model-settings button[type=submit]').click();
    await page.locator('#model-settings-status').filter({hasText:'Сохранено'}).waitFor();
    const settings = await page.evaluate(()=>window.api.invoke('models:settings'));
    assert.equal(settings.settings.escalation.data,'diagnostics');
    assert.equal(settings.settings.escalation.enabled,true);
    const disabled = await page.evaluate(async settings=>{
      if (!(await window.api.invoke('models:save',{...settings,autoDelegate:false})).ok) return;
      const tools = await window.api.invoke('workspace:tools');
      if (!(await window.api.invoke('models:save',settings)).ok) return;
      return tools.find(t=>t.name==='delegate.ask')?.description;
    },settings.settings);
    assert.match(disabled,/делегирование выключено/);
    const catalog = await page.evaluate(()=>window.api.invoke('workspace:tools'));
    assert.equal(catalog.filter(t=>t.name==='delegate.ask').length,1);
    assert.equal(catalog.find(t=>t.name==='delegate.ask').mode,'allow');
    const changed = structuredClone(settings.settings);
    changed.providers[0].url = 'https://other.invalid';
    assert.equal((await page.evaluate(s=>window.api.invoke('models:save',s),changed)).ok,false);
    await page.getByRole('button', {name:'Чаты',exact:true}).click();
    await page.locator('#btn-conv-new').click();
    await page.getByText('Чем помочь?').waitFor();
    const project = path.join(dir,'advice');
    await fs.mkdir(project);
    const bound = await page.evaluate(async root=>{
      const added = await window.api.invoke('project:permissions',{action:'add',root,activate:true});
      if (!added.ok || !added.active) return 'Регистрация папки: ' + added.error;
      const saved = await window.api.invoke('project:permissions',{action:'save',id:added.active,
        permissions:{read:true,list:true,create:true,edit:true,share:true}});
      const result = await window.api.invoke('project:settings',{mode:'autonomous',project:'',planner:'local'});
      if (!saved.ok) return 'Права проекта: ' + saved.error;
      return result.ok ? true : 'Настройки: ' + result.error;
    }, project);
    assert.equal(bound,true);
    await app.evaluate(({dialog})=>{
      globalThis.approvals = 0;
      dialog.showMessageBox = async()=>{globalThis.approvals++;return {response:0};};
    });
    const before = providerRequests.length;
    recovering = true;
    await send('Построй план подготовки материалов');
    await page.waitForFunction(async()=> (await window.api.invoke('project:plan')).run?.status === 'done');
    assert.equal(await app.evaluate(()=>globalThis.approvals),0);
    assert.equal(providerRequests.length,before+1);
    assert.equal(advised,2);
    const diagnosis = providerRequests.at(-1).messages.at(-1).content;
    assert.match(diagnosis,/argumentShape.*"count":0.*SSE.*"unchanged":true/);
    assert.doesNotMatch(diagnosis,/PRIVATE|undefined/);
    assert.ok(localRequests.some(r=>r.messages.some(m=>m.role==='tool' && m.tool_call_id==='advised-2' && JSON.parse(m.content).ok)));
    assert.doesNotMatch(JSON.stringify(providerRequests.at(-1)),/notes.txt|материалов|provider-only-electron/);
    assert.equal(await fs.readFile(path.join(project,'notes.txt'),'utf8'),'Локальный результат');
    await page.getByRole('button',{name:'Прогресс',exact:true}).click();
    // The summary reflects the last decision, including skips after the repair.
    const decisions = page.locator('#task-progress-panel details[data-stage="escalation-decisions"]');
    await decisions.locator('summary').click();
    await decisions.locator('p').filter({hasText:'Запуск · условия и разрешения проверены'}).waitFor();
    await page.locator('#task-progress-panel summary').filter({hasText:'Этап проверен'}).click();
    await page.locator('#task-progress-panel').getByText(/deepseek-mock.*12/).waitFor();
    await page.locator('#task-progress-panel').getByText(/fs.write · Вызов выполнен/).waitFor();
    await page.getByRole('button',{name:'Чаты',exact:true}).click();
    await page.evaluate(()=>window.api.invoke('intent:settings',{global:'auto'}));
    await page.locator('#btn-conv-new').click();
    await page.getByText('Чем помочь?').waitFor();
    const another = path.join(dir,'intent');
    await fs.mkdir(another);
    const compiled = await page.evaluate(async root=>{
      const added = await window.api.invoke('project:permissions',{action:'add',root,activate:true});
      await window.api.invoke('project:permissions',{action:'save',id:added.active,permissions:{read:true,list:true,create:true,edit:true,share:true}});
      return window.api.invoke('intent:compile',{action:'compile',command:'Разработай приложение для подготовки материалов'});
    },another);
    assert.equal(compiled.ok,true,compiled.error);
    assert.equal(intentChecks,3);
    assert.equal(compiled.draft.spec.goal,'Подготовь конспект');
    assert.deepEqual(compiled.draft.spec.requirements,['Подготовь материалы']);
    assert.equal(compiled.draft.recovery.providerRequests,1);
    assert.equal(providerRequests.length,before+2);
    assert.match(providerRequests.at(-1).messages.at(-1).content,/requirements/);
    assert.doesNotMatch(JSON.stringify(providerRequests.at(-1)),/материалов|конспект|provider-only-electron/);
    assert.equal(await app.evaluate(()=>globalThis.approvals),0);
    assert.deepEqual(errors, []);
    console.log('PROVIDER-ELECTRON PASS');
  } finally {
    if (app) {
      const child = app.process();
      if (child.exitCode == null && child.signalCode == null) {
        const exit = once(child, 'exit');
        app.windows()[0]?.evaluate(() => { void window.api.invoke('app:quit'); }).catch(() => {});
        await Promise.race([exit, delay(3000, null, { ref: false })]);
        if (child.exitCode == null && child.signalCode == null) {
          child.kill('SIGKILL');
          await exit;
        }
      }
    }
    await Promise.all(servers.map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }));
    await fs.rm(dir, { force: true, recursive: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
