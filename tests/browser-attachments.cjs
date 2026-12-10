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
  assert.deepEqual(browser.tools.map(({ name }) => name), ['browser.goto', 'browser.read', 'browser.scroll']);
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
