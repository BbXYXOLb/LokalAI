'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { spawn } = require('node:child_process');
const { gate, sleep } = require('../gate');
const { open } = require('../state');
const { authorize, safeTools } = require('../security');
const { createApi, chunks, markdown } = require('../api');
const { save, classify, MAX } = require('../files');
const { service } = require('../service');
const { createStore } = require('../../core/db');
const owner = '123456789', fakeToken = '123456:abcdefghijklmnopqrstuvwxyz_123';
const message = (id, text, from = Number(owner), type = 'private') => ({ update_id: id, message: { from: { id: from, is_bot: false }, chat: { id: from, type }, date: Math.floor(Date.now() / 1000), text } });
const callback = (id, data, from = Number(owner), type = 'private') => ({ update_id: id, callback_query: { id: 'query' + id, from: { id: from, is_bot: false }, message: { chat: { id: from, type } }, data } });
// Windows не умеет удалять открытые файлы: сначала закрываем SQLite,
// затем удаляем каталог; EPERM/EBUSY повторяем, реальные ошибки не гасим.
async function rmTemp(d) {
  for (let attempt = 1; attempt <= 25; attempt++) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
      return;
    } catch (e) {
      if (!fs.existsSync(d)) return;
      if (e.code !== 'EPERM' && e.code !== 'EBUSY') throw e;
      if (attempt === 25) {
        console.warn(`[telegram tests] cleanup: temp dir left behind (after ${attempt} attempts): ${d} (${e.code})`);
        return;
      }
      await sleep(100);
    }
  }
}
function temp(t) { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lokalai-telegram-')); t.after(() => rmTemp(d)); return d; }
async function until(fn, ms = 4000) { const end = Date.now() + ms; while (Date.now() < end) {
    if (fn())
        return;
    await sleep(10);
} throw Error('condition timed out'); }
function fixture(t, options = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lokalai-telegram-'));
  const state = open(path.join(d, 'state.sqlite')), store = createStore(path.join(d, 'lokalai.sqlite'));
  const ctrl = new AbortController(), sent = [], docs = [], calls = [];
  const api = { text: async (chat, text, markup) => { sent.push({ chat, text, markup }); }, document: async (chat, bytes, name, photo) => { docs.push({ chat, bytes: Buffer.from(bytes), name, photo }); }, call: async (method, p) => { calls.push({ method, p }); return true; }, download: async () => Buffer.from('Вложение UTF-8') };
  let llmCalls = 0;
  const llm = { chatComplete: async (m, o) => { llmCalls++; return { content: 'Ответ модели', toolCalls: null }; } };
  const monitor = { snapshot: async () => ({ engine: { modelLoaded: true }, gpu: { ok: true, utilPct: 20, tempC: 50, memoryUsedMiB: 12000, memoryTotalMiB: 16000 } }) };
  const svc = service({ api, state, store, owner, bot: 'testbot', llm, monitor, signal: ctrl.signal, lock: (fn, o) => gate(fn, { ...o, file: path.join(d, 'gate.sqlite') }), ...options });
  // node:test выполняет after-хуки в порядке регистрации: сначала закрываем
  // все SQLite-хэндлы (svc/store/state), и только потом удаляем каталог —
  // Windows не удаляет открытые файлы (EPERM).
  t.after(async () => {
    let closeErr;
    try {
      ctrl.abort();
      await svc.close();
      store.close();
      state.close();
    } catch (e) {
      closeErr = e;
    }
    await rmTemp(d);
    if (closeErr) throw closeErr;
  });
  return { d, state, store, ctrl, sent, docs, calls, svc, get llmCalls() { return llmCalls; } };
}
test('authorization: exact numeric ID, private chat and callbacks only', () => { assert.equal(authorize(message(1, 'hi'), owner), true); assert.equal(authorize(callback(1, 'stop'), owner), true); assert.equal(authorize(message(2, 'hi', 123), owner), false); assert.equal(authorize(message(3, 'hi', Number(owner), 'group'), owner), false); assert.equal(authorize(callback(4, 'stop', 123), owner), false); assert.equal(authorize(callback(5, 'stop', Number(owner), 'supergroup'), owner), false); const forged = message(6, 'hi'); forged.message.chat.id = 999; assert.equal(authorize(forged, owner), false); forged.message.chat.id = owner; assert.equal(authorize(forged, owner), false); const username = message(7, 'hi', 123); username.message.from.username = 'administrator'; assert.equal(authorize(username, owner), false); });
test('state: dedup durable, confirmation binding, expiry and one-time use', t => { const f = path.join(temp(t), 'db.sqlite'); let s = open(f); assert.equal(s.claim('a', 1), true); assert.equal(s.claim('a', 1), false); assert.equal(s.claim('b', 1), true); const id = s.issue(owner, 'export', { id: 5 }); assert.equal(s.consume(id, '999'), null); assert.deepEqual(s.consume(id, owner), { action: 'export', args: { id: 5 } }); assert.equal(s.consume(id, owner), null); assert.equal(s.consume(s.issue(owner, 'x', {}, -1), owner), null); const stale = s.issue(owner, 'x', {}); s.close(); s = open(f); assert.equal(s.claim('a', 1), false); assert.equal(s.consume(stale, owner), null); s.close(); });
test('remote allowlist rejects terminal, fs, browser, MCP, permission changes and path tricks', async () => { const r = safeTools(); for (const name of ['terminal.run', 'fs.read', 'browser.goto', 'browser.eval', 'mcp__x__exec', 'project.run', 'config.set', 'constructor', '__proto__'])
    assert.equal((await r.call(name, { path: '../../.ssh/id_rsa', cmd: 'type token.dpapi' })).ok, false); assert.deepEqual((await r.call('text_stats', { text: 'one two\nthree' })).result, { characters: 13, words: 3, lines: 2 }); assert.equal((await r.call('text_stats', { text: 'x'.repeat(16001) })).ok, false); assert.deepEqual(safeTools(false).names(), []); });
test('files stored as bounded BLOBs, no user paths, MIME mismatch and quota', t => { const s = open(path.join(temp(t), 'state.sqlite')); try {
    const a = save(s, owner, Buffer.from('plain text'), 'txt');
    assert.match(a.id, /^[0-9a-f-]{36}$/);
    assert.equal(Buffer.from(s.db.prepare('SELECT bytes FROM files WHERE id=?').get(a.id).bytes).toString(), 'plain text');
    assert.throws(() => save(s, owner, Buffer.alloc(MAX + 1), 'txt'));
    assert.throws(() => save(s, owner, Buffer.from([0, 1, 2]), 'txt'));
    assert.throws(() => save(s, owner, Buffer.from('text'), 'png'));
    assert.throws(() => save(s, owner, Buffer.from([0xff, 0xfe, 0xfd]), 'txt'));
    assert.throws(() => save(s, owner, Buffer.from('text'), '../../secret'));
    for (let i = 0; i < 49; i++)
        save(s, owner, Buffer.from('x'), 'txt');
    assert.throws(() => save(s, owner, Buffer.from('x'), 'txt'));
}
finally {
    s.close();
} });
test('service: unauthorized traffic ignored, ordinary chat and multi-step core agent, dedup and history', async (t) => { let n = 0; const f = fixture(t, { llm: { chatComplete: async (m, o) => { assert.ok(m.every(x => !JSON.stringify(x).includes(fakeToken))); n++; if (n === 1)
            return { content: '', toolCalls: [{ id: 'a', name: 'text_stats', arguments: { text: 'a b' } }] }; assert.ok(m.some(x => x.role === 'tool' && x.content.includes('words'))); return { content: 'Итог **готов**' }; } } }); await f.svc.handle(message(1, 'intruder', 42)); await f.svc.handle(message(2, 'group', Number(owner), 'group')); await f.svc.handle(message(3, 'count')); await f.svc.handle(message(3, 'count')); await until(() => f.state.db.prepare("SELECT count(*) n FROM jobs WHERE state='done'").get().n === 1); assert.equal(n, 2); const j = f.state.db.prepare('SELECT * FROM jobs').get(); assert.equal(f.store.listMessages(j.conv).filter(m => m.role !== 'system').length, 2); assert.equal(f.store.getTask(j.task).status, 'done'); assert.equal(f.sent.some(x => x.text.includes('Итог')), true); });
test('service: queue serialized, /stop aborts active and clears waiting', async (t) => { let active = 0, peak = 0; const f = fixture(t, { llm: { chatComplete: async (m, o) => { active++; peak = Math.max(peak, active); try {
            await sleep(10000, o.signal);
            return { content: 'late' };
        }
        catch {
            return { aborted: true };
        }
        finally {
            active--;
        } } } }); await f.svc.handle(message(1, 'one')); await f.svc.handle(message(2, 'two')); await until(() => active === 1); await f.svc.handle(message(3, '/stop')); await until(() => f.state.db.prepare("SELECT count(*) n FROM jobs WHERE state='cancelled'").get().n === 2); assert.equal(peak, 1); assert.equal(active, 0); assert.equal(f.state.db.prepare("SELECT count(*) n FROM jobs WHERE state='done'").get().n, 0); });
test('service: local history/memory not exposed; remote facts available; export confirmation replay blocked', async (t) => { let captured; const f = fixture(t, { llm: { chatComplete: async (m) => { captured = m; return { content: 'exportable' }; } } }); const local = f.store.createConversation('private local'); f.store.addMessage(local, { role: 'user', content: 'LOCAL_SECRET' }); f.store.addMemory('fact', 'LOCAL_SECRET', 99); await f.svc.handle(message(1, '/history ' + local)); assert.match(f.sent.at(-1).text, /недоступен/); await f.svc.handle(message(2, '/memory add remote fact')); await f.svc.handle(message(3, 'ask')); await until(() => f.state.db.prepare("SELECT count(*) n FROM jobs WHERE state='done'").get().n === 1); assert.ok(JSON.stringify(captured).includes('remote fact')); assert.ok(!JSON.stringify(captured).includes('LOCAL_SECRET')); const id = f.state.db.prepare('SELECT id FROM jobs').get().id; await f.svc.handle(callback(4, 'export:' + id)); const c = f.sent.at(-1).markup.inline_keyboard[0][0].callback_data; await f.svc.handle(callback(5, c, 42)); assert.equal(f.docs.length, 0); await f.svc.handle(callback(6, c)); await f.svc.handle(callback(7, c)); assert.equal(f.docs.length, 1); assert.equal(f.docs[0].bytes.toString(), 'exportable'); });
test('service: inbound text attachment, stored safe, confirmation export, no path read', async (t) => { const f = fixture(t); const u = message(1, ''); u.message.document = { file_id: 'opaque', file_size: 20, mime_type: 'text/plain', file_name: '../../token.dpapi' }; await f.svc.handle(u); await until(() => f.state.db.prepare("SELECT count(*) n FROM jobs WHERE state='done'").get().n === 1); const row = f.state.db.prepare('SELECT * FROM files').get(); assert.equal(row.kind, 'txt'); await f.svc.handle(callback(2, 'file:' + row.id)); const c = f.sent.at(-1).markup.inline_keyboard[0][0].callback_data; await f.svc.handle(callback(3, c)); assert.equal(f.docs[0].name, 'attachment.txt'); assert.equal(f.docs[0].bytes.toString(), 'Вложение UTF-8'); });
test('service: stopped task can be explicitly restarted once', async (t) => { let first = true; const f = fixture(t, { llm: { chatComplete: async (m, o) => { if (first) {
            first = false;
            await sleep(10000, o.signal).catch(() => { });
            return { aborted: true };
        } return { content: 'resumed' }; } } }); await f.svc.handle(message(1, 'job')); await until(() => !first); await f.svc.handle(message(2, '/stop')); await until(() => f.state.db.prepare("SELECT count(*) n FROM jobs WHERE state='cancelled'").get().n === 1); await f.svc.handle(message(3, '/continue 1')); await until(() => f.state.db.prepare("SELECT count(*) n FROM jobs WHERE state='done'").get().n === 1); await f.svc.handle(message(4, '/continue 1')); assert.equal(f.state.db.prepare('SELECT count(*) n FROM jobs').get().n, 2); });
test('service: /load and /unload fail closed; no model lifecycle invocation', async (t) => { const f = fixture(t); await f.svc.handle(message(1, '/load')); assert.match(f.sent.at(-1).text, /заблокировано/); await f.svc.handle(message(2, '/unload')); const c = f.sent.at(-1).markup.inline_keyboard[0][0].callback_data; await f.svc.handle(callback(3, c)); assert.match(f.sent.at(-1).text, /заблокирована/); assert.equal(f.llmCalls, 0); });
test('service: /status, stale messages, rate limiting', async (t) => { const f = fixture(t, { notBefore: 100 }); const stale = message(1, 'old'); stale.message.date = 99; await f.svc.handle(stale); assert.equal(f.llmCalls, 0); await f.svc.handle(message(2, '/status')); assert.match(f.sent.at(-1).text, /VRAM 12000\/16000/); for (let i = 3; i < 26; i++)
    await f.svc.handle(message(i, '/help')); assert.ok(f.state.db.prepare("SELECT count(*) n FROM audit WHERE event='rate_limited'").get().n >= 1); await f.svc.handle(message(26, '/stop')); assert.match(f.sent.at(-1).text, /остановка/); });
test('SQLite gate shared across separate processes; cancellation while waiting', async (t) => { const file = path.join(temp(t), 'lock.sqlite'); const child = spawn(process.execPath, ['-e', `const {gate,sleep}=require(${JSON.stringify(path.resolve(__dirname, '../gate'))});gate(async()=>{console.log('locked');await sleep(500)},{file:${JSON.stringify(file)}}).catch(()=>process.exitCode=1)`], { stdio: ['ignore', 'pipe', 'ignore'] }); t.after(() => child.kill()); await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); }); const ctrl = new AbortController(); let ran = false; const waiter = gate(() => { ran = true; }, { file, signal: ctrl.signal }); ctrl.abort(); await assert.rejects(waiter); assert.equal(ran, false); await gate(() => { ran = true; }, { file }); assert.equal(ran, true); });
test('Telegram mock HTTP: long polling, backoff, duplicate update, offset and shutdown without GUI', async (t) => { let polls = 0; const offsets = []; const ctrl = new AbortController(); const d = temp(t); const server = http.createServer(async (req, res) => { let body = ''; for await (const b of req)
    body += b; const p = JSON.parse(body || '{}'); res.setHeader('content-type', 'application/json'); if (req.url.endsWith('/getUpdates')) {
    polls++;
    offsets.push(p.offset);
    if (polls === 1) {
        res.statusCode = 503;
        return res.end(JSON.stringify({ ok: false, error_code: 503 }));
    }
    if (polls === 2)
        return res.end(JSON.stringify({ ok: true, result: [message(1, 'hello'), message(1, 'hello')] }));
    await sleep(20);
    return res.end(JSON.stringify({ ok: true, result: [] }));
} res.end(JSON.stringify({ ok: true, result: { message_id: 1 } })); }); await new Promise(r => server.listen(0, '127.0.0.1', r)); t.after(() => { server.closeAllConnections(); server.close(); }); const api = createApi(fakeToken, { base: `http://127.0.0.1:${server.address().port}`, signal: ctrl.signal, sendInterval: 0 }); const f = fixture(t, { api, signal: ctrl.signal, backoffBase: 5 }); const poll = f.svc.poll(); await until(() => f.state.db.prepare("SELECT count(*) n FROM jobs WHERE state='done'").get().n === 1); await until(() => polls >= 3); assert.ok(offsets.includes(2)); assert.equal(f.state.db.prepare('SELECT count(*) n FROM jobs').get().n, 1); assert.ok(f.state.db.prepare("SELECT count(*) n FROM audit WHERE event='poll_failed'").get().n >= 1); ctrl.abort(); await poll; });
test('Telegram mock HTTP: long Unicode replies, Markdown entities, 429 retry and invalid file path', async (t) => { const sent = []; let attempts = 0; const server = http.createServer(async (req, res) => { let body = ''; for await (const b of req)
    body += b; const p = JSON.parse(body || '{}'); res.setHeader('content-type', 'application/json'); if (req.url.endsWith('/getFile'))
    return res.end(JSON.stringify({ ok: true, result: { file_path: '../../token.dpapi', file_size: 5 } })); attempts++; if (attempts === 1) {
    res.statusCode = 429;
    return res.end(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 1 } }));
} sent.push(p); res.end(JSON.stringify({ ok: true, result: { message_id: 1 } })); }); await new Promise(r => server.listen(0, '127.0.0.1', r)); t.after(() => { server.closeAllConnections(); server.close(); }); const api = createApi(fakeToken, { base: `http://127.0.0.1:${server.address().port}`, sendInterval: 0 }); const input = '😀'.repeat(4000); await api.text(owner, input); assert.equal(sent.map(x => x.text).join(''), input); assert.ok(sent.every(x => x.text.length <= 3500)); assert.equal(attempts, sent.length + 1); assert.deepEqual(markdown('😀 **abc** `x`'), { text: '😀 abc x', entities: [{ type: 'bold', offset: 3, length: 3 }, { type: 'code', offset: 7, length: 1 }] }); assert.equal(chunks(input).join(''), input); await assert.rejects(api.download('opaque', MAX)); });
test('image type checks and return image as Telegram photo', async (t) => { const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1sAAAAASUVORK5CYII=', 'base64'); assert.equal(classify(png), 'png'); assert.throws(() => classify(png.subarray(0, 10))); const bad = Buffer.from(png); bad.writeUInt32BE(100000, 16); assert.throws(() => classify(bad)); const f = fixture(t, { api: { text: async () => { }, call: async () => true, download: async () => png, document: async () => { } } }); const u = message(1, ''); u.message.document = { file_id: 'p', file_size: png.length, mime_type: 'image/png' }; await f.svc.handle(u); assert.equal(f.state.db.prepare('SELECT kind FROM files').get().kind, 'png'); assert.equal(f.state.db.prepare('SELECT count(*) n FROM jobs').get().n, 0); });
test('reused SQLite IDs cannot expose local conversation or task', async (t) => { const f = fixture(t); await f.svc.handle(message(1, 'hello')); await until(() => f.state.db.prepare("SELECT count(*) n FROM jobs WHERE state='done'").get().n === 1); const j = f.state.db.prepare('SELECT * FROM jobs').get(); f.store.deleteConversation(j.conv); f.state.db.prepare("UPDATE convs SET marker='different' WHERE id=?").run(j.conv); await f.svc.handle(message(2, '/history ' + j.conv)); assert.match(f.sent.at(-1).text, /недоступен/); await f.svc.handle(message(3, 'fresh')); await until(() => f.state.db.prepare("SELECT count(*) n FROM jobs WHERE state='done'").get().n === 2); const ids = f.state.db.prepare('SELECT conv FROM jobs ORDER BY id').all(); assert.notEqual(ids[0].conv, ids[1].conv); });
test('compression uses actual core compressor and persists summary', async (t) => { let summaries = 0; const f = fixture(t, { llm: { chatComplete: async (m) => { if (m[0].content.startsWith('Сожми диалог')) {
            summaries++;
            return { content: 'Сводка mock' };
        } return { content: 'ok' }; } } }); await f.svc.handle(message(1, '/new')); const id = f.state.db.prepare('SELECT id FROM convs').get().id; for (let i = 0; i < 10; i++)
    f.store.addMessage(id, { role: i % 2 ? 'assistant' : 'user', content: 'слово '.repeat(3500) }); await f.svc.handle(message(2, 'вопрос')); await until(() => f.state.db.prepare("SELECT count(*) n FROM jobs WHERE state='done'").get().n === 1); assert.equal(summaries, 1); assert.equal(f.store.getConversationSummary(id), 'Сводка mock'); });
test('real core llm client over isolated HTTP mock, no actual llama-server', async (t) => { let requests = 0; const server = http.createServer(async (req, res) => { let body = ''; for await (const b of req)
    body += b; const p = JSON.parse(body); assert.ok(p.messages.some(m => m.content === 'mock query')); requests++; assert.equal(p.stream, true); res.setHeader('content-type', 'text/event-stream'); res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'HTTP mock answer' } }], usage: { completion_tokens: 3, total_tokens: 20 } }) + '\n\ndata: [DONE]\n\n'); }); await new Promise(r => server.listen(0, '127.0.0.1', r)); t.after(() => { server.closeAllConnections(); server.close(); }); const config = require('../../core/config').getConfig(); const saved = { ...config.engine }; config.engine = { ...saved, host: '127.0.0.1', port: server.address().port, apiKey: 'mock' }; t.after(() => { config.engine = saved; }); const f = fixture(t, { llm: require('../../core/llm') }); await f.svc.handle(message(1, 'mock query')); await until(() => f.state.db.prepare("SELECT count(*) n FROM jobs WHERE state='done'").get().n === 1); assert.equal(requests, 1); assert.equal(f.state.db.prepare('SELECT answer FROM jobs').get().answer, 'HTTP mock answer'); });
