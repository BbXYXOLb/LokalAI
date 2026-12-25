'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { checkedFiles, createAttachmentSession, telegramLayout } = require('../core/tools/browser-attachments');

test('local Playwright fixture exercises hidden input, chooser, confirmations and duplicate prevention', async (t) => {
  const { chromium } = require('playwright');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lokalai-upload-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  await fs.writeFile(path.join(root, 'photo.jpg'), 'fixture-photo');
  await fs.writeFile(path.join(root, 'document.pdf'), 'fixture-document');
  const server = http.createServer((_, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html>
    <h1>Test Contact</h1>
    <input id="hidden" type="file" multiple hidden onchange="stage(this)">
    <button id="chooser" onclick="const input = document.createElement('input'); input.type='file'; input.multiple=true; input.onchange=()=>stage(input); input.click()">Attach</button>
    <section id="preview" hidden><h2>Send files</h2><textarea></textarea><button id="send">Send</button><button id="cancel">Cancel</button></section>
    <div id="messages"></div>
    <script>
      let fileNames;
      function stage(input) { fileNames = [...input.files].map(f=>f.name); document.querySelector('#preview').hidden=false; }
      document.querySelector('#cancel').onclick=()=>document.querySelector('#preview').hidden=true;
      document.querySelector('#send').onclick=()=>{
        if(window.hold) return;
        const el=document.createElement('article');
        el.innerHTML='<span data-attachment></span>';
        el.lastChild.textContent=fileNames.join(',');
        el.append(document.querySelector('textarea').value);
        document.querySelector('#messages').append(el);
        document.querySelector('#preview').hidden=true;
      };
    </script>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const browser = await chromium.launch({ executablePath: process.env.LOKALAI_TEST_CHROMIUM || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:' + server.address().port);
  const scope = { sandboxRoot: root };
  assert.throws(() => checkedFiles(['absent.jpg'], scope), /Файл не найден/);
  assert.throws(() => checkedFiles(['../outside.jpg'], scope), /Недопустимый путь/);
  const [a, k] = ['a', 'k'].map((version) => telegramLayout('https://web.telegram.org/' + version + '/'));
  assert.ok(a && k && a !== k);
  const layout = { title: 'h1', preview: '#preview', previewTitle: 'h2', caption: 'textarea', send: '#send', cancel: '#cancel', outgoing: 'article' };
  const generic = createAttachmentSession(page, root);
  const basic = checkedFiles(['photo.jpg'], scope);
  assert.deepEqual((await generic.upload({ selector: '#hidden' }, basic, async () => true)).attached, ['photo.jpg']);
  await page.locator('#cancel').click();
  const upload = createAttachmentSession(page, root, () => layout);
  const photos = checkedFiles(['photo.jpg', 'document.pdf'], scope);
  const approve = async () => true;
  const args = { selector: '#hidden', recipient: 'Test Contact', caption: 'Fixture', mode: 'file' };
  await assert.rejects(upload.upload({ ...args, recipient: 'Wrong' }, photos, approve), /Получатель/);
  await assert.rejects(upload.upload(args, photos, async () => false), /отклонено/);
  assert.equal(await page.locator('#preview').isVisible(), false);
  assert.equal((await upload.upload(args, photos.slice(0, 1), approve)).preview, true);
  await assert.rejects(upload.guard('click'), /черновик/);
  assert.equal((await upload.send(async () => false)).status, 'cancelled');
  assert.equal(await page.locator('article').count(), 0);
  assert.equal((await upload.cancel()).status, 'cancelled');

  const pending = await upload.upload({ ...args, selector: '#chooser', chooser: true }, photos, approve);
  assert.deepEqual(pending.files, ['photo.jpg', 'document.pdf']);
  const result = await upload.send((phase, data) => {
    assert.equal(phase, 'send');
    assert.deepEqual(data, { recipient: 'Test Contact', files: ['photo.jpg', 'document.pdf'], caption: 'Fixture', mode: 'file', previewTitle: 'Send files' });
    return true;
  });
  assert.equal(result.status, 'outgoing-visible');
  await upload.upload(args, photos, approve);
  await assert.rejects(upload.send(approve), /уже отправлялись/);
  assert.equal(await page.locator('article').count(), 1);
  await upload.cancel();

  await fs.writeFile(path.join(root, 'later.jpg'), 'another-fixture');
  const later = checkedFiles(['later.jpg'], scope);
  await assert.rejects(upload.upload({ ...args, mode: 'media' }, later, approve), /Предпросмотр не подтверждает/);
  await upload.cancel();
  await upload.upload({ ...args, caption: 'Uncertain' }, later, approve);
  await page.evaluate(() => { window.hold = true; });
  assert.equal((await upload.send(approve)).status, 'uncertain');
  assert.equal((await upload.send(() => assert.fail('Unexpected retry'))).status, 'uncertain');
  assert.equal(await page.locator('article').count(), 1);
});

test('изолированный браузер исследования читает новые данные и не выдаёт инструменты изменения страниц', async (t) => {
  const { createBrowserTools, createPlaywrightAdapter } = require('../core/tools/browser');
  const { createProgressGuard } = require('../core/project-progress-guard');
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lokalai-research-'));
  const server = http.createServer((request, response) => {
    const title = request.url === '/second' ? 'Second company' : 'First company';
    response.setHeader('content-type', 'text/html');
    response.end('<title>Public catalogue fixture</title><ul id="results"><li>' + title + '</li></ul>');
  });
  const browser = createBrowserTools({ readOnly: true, hasProjects: () => true,
    createAdapter: () => createPlaywrightAdapter({ profileDir, executablePath: process.env.LOKALAI_TEST_CHROMIUM || undefined }),
  });
  t.after(async () => {
    await browser.close();
    server.close();
    await fs.rm(profileDir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  assert.deepEqual(browser.tools.filter(({ name }) => !name.startsWith('browser.tabs.')).map(({ name }) => name), ['browser.goto', 'browser.read', 'browser.scroll']);
  const [navigate, read] = browser.tools;
  const url = 'http://127.0.0.1:' + server.address().port;
  const task = {};
  const guard = createProgressGuard(task, { limit: 1, recoveries: 1, save() {} });
  assert.equal(guard.next(), false);
  await navigate.run({ url });
  const first = await read.run({ selector: '#results' });
  assert.match(first.text, /First company/);
  assert.equal(guard.record('browser.read', '.', first.text), true);
  assert.equal(guard.next(), false);
  assert.equal(guard.record('browser.read', '.', (await read.run({ selector: '#results' })).text), false);
  assert.equal(guard.next(), true);
  await navigate.run({ url: url + '/second' });
  const after = await read.run({ selector: '#results' });
  assert.match(after.text, /Second company/);
  assert.equal(guard.record('browser.read', '.', after.text), true);
  guard.flush();
  assert.equal(task.progressDiagnostics.at(-1).stagnant, 0);
});

test('нативное колесо прокручивает вложенный виртуальный список и ждёт новые карточки', async (t) => {
  const { createBrowserTools, createPlaywrightAdapter } = require('../core/tools/browser');
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lokalai-scroll-'));
  const server = http.createServer((request, response) => {
    response.setHeader('content-type', 'text/html');
    if (request.url === '/rows') return setTimeout(() => response.end('<li data-id="b">Second record</li>'), 220);
    response.end(`<!doctype html><title>Dynamic catalogue</title>
      <style>#outer{height:320px;overflow:auto}#panel{height:170px;width:420px;overflow:auto}#spacer{height:2200px}</style>
      <div id="outer"><div id="panel"><div id="spacer"><ul><li data-id="a">First record</li></ul></div></div><div style="height:600px"></div></div>
      <script>
      const panel = document.querySelector('#panel');
      panel.addEventListener('wheel', (event) => {
        if (event.isTrusted && !window.loading) {
          window.loading = true;
          fetch('/rows').then((r) => r.text()).then((text) => document.querySelector('ul').innerHTML = text);
        }
      });
      </script>`);
  });
  const browser = createBrowserTools({ readOnly: true, hasProjects: () => true,
    createAdapter: () => createPlaywrightAdapter({ profileDir, executablePath: process.env.LOKALAI_TEST_CHROMIUM || undefined }),
  });
  t.after(async () => {
    await browser.close();
    server.close();
    await fs.rm(profileDir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const [navigate, read, scroll] = browser.tools;
  await navigate.run({ url: 'http://127.0.0.1:' + server.address().port });
  const args = { selector: 'ul', itemSelector: 'li', keyAttribute: 'data-id', delta: 240, waitMs: 1800 };
  const result = await scroll.run(args);
  assert.equal(result.before.clientHeight, 170);
  assert.ok(result.after.scrollTop > result.before.scrollTop);
  assert.equal(result.newItems, 1);
  assert.deepEqual(result.items.map(({ key }) => key), ['a', 'b']);
  assert.doesNotMatch((await read.run({ selector: 'ul' })).text, /First record/);
  const retry = await scroll.run({ ...args, delta: 4000, waitMs: 300 });
  assert.equal(retry.items.length, 0);
  const end = await scroll.run({ ...args, waitMs: 250 });
  assert.equal(end.moved, false);
  assert.equal(end.atEnd, true);
  assert.equal(end.reason, 'end-or-waiting-for-data');
});

test('200 + 100 записей переживают смену вкладок, навигацию и перезапуск SQLite', async (t) => {
  const { createBrowserTools, createPlaywrightAdapter } = require('../core/tools/browser');
  const { createTaskData } = require('../core/tools/task-data');
  const { createStore } = require('../core/db');
  const { spawnSync } = require('node:child_process');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lokalai-durable-catalogue-'));
  const visits = [];
  const server = http.createServer((request, response) => {
    if (!['/a', '/b'].includes(request.url)) return response.writeHead(404).end();
    visits.push(request.url);
    const prefix = request.url.slice(1);
    const quantity = prefix === 'a' ? 200 : 100;
    const entries = Array.from({ length: quantity }, (_, n) => ({ id: prefix + n, name: 'Организация ' + prefix + n, token: 'DO_NOT_PERSIST' }));
    response.setHeader('content-type', 'text/html');
    response.end('<title>Catalogue ' + prefix + '</title><script>window.__results = ' + JSON.stringify(entries) + '</script>');
  });
  const database = path.join(dir, 'state.sqlite');
  let store = createStore(database);
  const convId = store.createConversation();
  const scope = (file) => {
    if (path.basename(file) !== file) throw new Error('Вне рабочей директории');
    return path.join(dir, file);
  };
  const makeData = (id = convId) => createTaskData({ store, convId: id, owner: 'task-1', check: scope });
  const browser = createBrowserTools({
    taskData: () => makeData(),
    createAdapter: (options) => createPlaywrightAdapter({ ...options, executablePath: process.env.LOKALAI_TEST_CHROMIUM || undefined }),
    profileDir: path.join(dir, 'profile'),
  });
  t.after(async () => { await browser.close(); await new Promise((resolve) => server.close(resolve)); store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const call = (name, args = {}) => browser.tools.find((tool) => tool.name === 'browser.' + name).run(args);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const first = (await call('tabs.list')).tabs[0].id;
  await call('goto', { tabId: first, url: url + '/a' });
  const capture = { source: '__results', dataset: 'companies', key: 'id', columns: ['id', 'name'] };
  assert.equal((await call('persist', { ...capture, watch: true, tabId: first })).total, 200);
  await call('eval', { tabId: first, expression: 'window.__results[0].name = "Уточнено"' });
  const second = (await call('tabs.create')).id;
  await call('goto', { tabId: second, url: url + '/b' });
  assert.equal((await call('eval', { tabId: second, expression: 'window.__results', save: capture })).total, 300);
  await call('tabs.switch', { tabId: first });
  assert.match((await call('tabs.info', { tabId: first })).url, /\/a$/);
  await call('tabs.close', { tabId: second });
  assert.equal((await call('tabs.list')).tabs.length, 1);
  // A real navigation destroys A's document after its registered changes are flushed.
  const navigation = await call('goto', { tabId: first, url: url + '/a' });
  assert.equal(navigation.saved[0].updated, 1);
  await browser.close();
  assert.deepEqual(visits, ['/a', '/b', '/a']);
  store.close();

  const root = path.resolve(__dirname, '..');
  const script = `
    const assert = require('node:assert/strict');
    const { createStore } = require('./core/db');
    const { createTaskData } = require('./core/tools/task-data');
    const { createDocumentTools } = require('./core/tools/documents');
    const path = require('node:path');
    const fs = require('node:fs');
    const store = createStore(process.argv[1]);
    const dir = process.argv[2];
    const check = (name) => path.join(dir, path.basename(name));
    const data = createTaskData({ store, convId: Number(process.argv[3]), owner: 'task-1', check });
    const read = data.tools.find(({ name }) => name === 'data.read');
    assert.equal(read.run({ dataset: 'companies' }).total, 300);
    assert.deepEqual(read.run({ dataset: 'companies', query: 'Уточнено' }).rows, [{ id: 'a0', name: 'Уточнено' }]);
    assert.deepEqual(read.run({ dataset: 'companies', query: 'DO_NOT_PERSIST' }).rows, []);
    (async () => {
      const exportData = data.tools.find(({ name }) => name === 'data.export');
      const options = { dataset: 'companies', columns: ['id', 'name'] };
      assert.equal((await exportData.run({ ...options, output: 'checkpoint.json' })).count, 300);
      assert.equal((await exportData.run({ ...options, output: 'checkpoint.csv' })).count, 300);
      if (process.argv[4] === 'xlsx') {
        assert.equal((await exportData.run({ ...options, output: 'final.xlsx' })).count, 300);
        assert.equal(fs.readFileSync(check('final.xlsx')).subarray(0, 2).toString(), 'PK');
        const reader = createDocumentTools({ sandboxRoot: dir, check }).find(({ name }) => name === 'document.read');
        const checked = await reader.run({ input: 'final.xlsx', limit: 20000 });
        assert.match(checked.content, /a0\\tУточнено/);
        assert.equal(checked.content.split('\\n').filter((line) => /^[ab]\\d+\\t/.test(line)).length, 300);
      }
    })().catch((error) => { console.error(error); process.exitCode = 1; });
  `;
  let office = spawnSync(process.env.LOKALAI_SOFFICE || 'soffice', ['--version'], { timeout: 5000 }).status === 0;
  if (!office && process.platform === 'win32' && process.env.ProgramFiles) {
    office = spawnSync(path.join(process.env.ProgramFiles, 'LibreOffice', 'program', 'soffice.com'), ['--version'], { timeout: 5000 }).status === 0;
  }
  const restart = spawnSync(process.execPath, ['-e', script, database, dir, String(convId), office ? 'xlsx' : 'json'], { cwd: root, encoding: 'utf8', timeout: 90000 });
  assert.equal(restart.status, 0, restart.stderr);
  if (!office) t.diagnostic('LibreOffice недоступен. Проверены JSON и CSV; XLSX-проверка пропущена.');
  assert.deepEqual(visits, ['/a', '/b', '/a']);
  store = createStore(database);
  assert.deepEqual(makeData(store.createConversation()).tools.find(({ name }) => name === 'data.read').run({}).datasets, []);
});

test('CDP переподключение восстанавливает ID вкладок агента и не даёт закрыть чужую вкладку', async (t) => {
  const { chromium } = require('playwright');
  const { spawn } = require('node:child_process');
  const { setTimeout: delay } = require('node:timers/promises');
  const { createBrowserTools } = require('../core/tools/browser');
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'lokalai-cdp-tabs-'));
  const child = spawn(process.env.LOKALAI_TEST_CHROMIUM || chromium.executablePath(), [
    '--headless=new', '--no-sandbox', '--remote-debugging-port=0', '--disable-gpu', '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  const exit = once(child, 'exit').catch(() => {});
  let external, agent;
  t.after(async () => {
    await agent?.close();
    await external?.close();
    child.kill();
    await exit;
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 3 });
  });
  let port;
  for (let attempt = 0; attempt < 100 && !port; attempt++) {
    await delay(50);
    try { port = Number((await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); }
    catch { /* Wait for Chromium startup. */ }
  }
  assert.ok(port);
  external = await chromium.connectOverCDP('http://127.0.0.1:' + port);
  const externalContext = external.contexts()[0];
  const personal = externalContext.pages()[0];
  const cdp = await externalContext.newCDPSession(personal);
  const personalId = (await cdp.send('Target.getTargetInfo')).targetInfo.targetId;
  await cdp.detach();
  agent = createBrowserTools({ getSession: () => ({ mode: 'user', port }) });
  const run = (action, args = {}) => agent.tools.find(({ name }) => name === 'browser.tabs.' + action).run(args);
  const first = await run('list');
  assert.equal(first.otherTabs, 1);
  assert.equal(first.tabs.length, 1);
  assert.notEqual(first.tabs[0].id, personalId);
  const second = await run('create');
  await agent.close(); // Detach CDP, leaving Chromium and its targets running.
  const reopened = await run('list');
  assert.deepEqual(reopened.tabs.map(({ id }) => id).sort(), [first.tabs[0].id, second.id].sort());
  await assert.rejects(run('close', { tabId: personalId }), /Вкладка агента/);
  assert.equal(personal.isClosed(), false);
});

test('один каталог на четырёх уровнях — браузер, SQLite, CSV и XLSX через агента',async t=>{
  const {createBrowserTools,createPlaywrightAdapter}=require('../core/tools/browser');
  const {createTaskData}=require('../core/tools/task-data');
  const {createStore}=require('../core/db');
  const {createAgent}=require('../core/agent');
  const {createRegistry}=require('../core/tools/registry');
  const {createDocumentTools}=require('../core/tools/documents');
  const generation=require('../core/generation');
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'levels-'));
  const check=file=>path.join(dir,path.basename(file));
  const database=check('records.sqlite');
  let store=createStore(database);
  const server=http.createServer((req,res)=>{
    const prefix=req.url.slice(1);
    const rows=Array.from({length:prefix==='a'?200:100},(_,i)=>({id:prefix+i,name:'Компания '+i}));
    res.setHeader('content-type','text/html');
    res.end('<script>window.rows='+JSON.stringify(rows)+'</script>');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const url='http://127.0.0.1:'+server.address().port;
  let data;
  const browser=createBrowserTools({taskData:()=>data,profileDir:check('profile'),
    createAdapter:options=>createPlaywrightAdapter({...options,executablePath:process.env.LOKALAI_TEST_CHROMIUM || undefined})});
  t.after(async()=>{await browser.close();server.close();store.close();await fs.rm(dir,{recursive:true,force:true});});
  const office=require('node:child_process').spawnSync(process.env.LOKALAI_SOFFICE || 'soffice',['--version'],{timeout:5000}).status===0;
  if (!office) t.diagnostic('Нет LibreOffice, пропущена только часть XLSX');
  let catalog;
  for(const level of Object.keys(generation.levels)){
    const convId=store.createConversation();
    const started=Date.now();
    const dataset='companies',columns=['id','name'];
    const scope={convId,owner:'fixture',check};
    data=createTaskData({...scope,store});
    const registry=createRegistry().addMany([...browser.tools,...data.tools]);
    const calls=['a','b'].flatMap(site=>[['browser.goto',{url:url+'/'+site}],
      ['browser.persist',{source:'rows',dataset,key:'id',columns}]]);
    for (const ext of office?['csv','xlsx']:['csv']) calls.push(['data.export',{dataset,columns,output:level+'.'+ext}]);
    const {serve,call}=require('./model-server.cjs');
    const wire=await serve(t,body=>{
      catalog??=body.tools;
      assert.deepEqual(body.tools,catalog);
      const next=calls.shift();
      return next?call(...next):{text:'Итог'};
    });
    const agent=createAgent({tools:registry,generation:generation.resolve({},level,65536),
      llm:{chatComplete:require('../core/llm').chatStream}});
    const result=await agent.run({prompt:'Собери данные и экспортируй'});
    const failed=result.steps.filter(s=>s.kind==='tool'&&!s.ok);
    assert.deepEqual(failed,[]);
    assert.ok(result.ok);
    store.close();
    store=createStore(database);
    assert.equal(createTaskData({...scope,store}).tools.find(t=>t.name==='data.read').run({dataset}).total,300);
    assert.equal((await fs.readFile(check(level+'.csv'),'utf8')).trim().split('\n').length,301);
    if(office){
      const read=createDocumentTools({sandboxRoot:dir,check}).find(t=>t.name==='document.read');
      const report=await read.run({input:level+'.xlsx',limit:20000});
      assert.equal(report.content.split('\n').filter(line=>/^[ab]\d+\t/.test(line)).length,300);
    }
    if(process.env.LOKALAI_METRICS) await fs.appendFile(process.env.LOKALAI_METRICS,
      JSON.stringify({name:'browser-'+level,requests:wire.requests.length,external:0,retries:result.retries,
        status:result.reason,verified:office,rows:300,ms:Date.now()-started})+'\n');
  }
});
