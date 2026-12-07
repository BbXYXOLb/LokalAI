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
