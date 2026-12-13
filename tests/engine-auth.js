'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once, EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { validate, effective } = require('../core/engine-profiles');
const { protect, resolve } = require('../core/engine-credentials');

test('custom WSL launch, health, models, props and tool streaming use the effective Bearer key', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lokalai-wsl-auth-'));
  t.after(() => fs.rmSync(temp, { force: true, recursive: true }));
  for (const dir of ['core', 'telegram']) fs.cpSync(path.join(__dirname, '..', dir), path.join(temp, dir), { recursive: true });
  const calls = [];
  let required = 'fixture-bearer';
  let ready = true;
  const server = http.createServer(async (req, res) => {
    calls.push(req.url);
    if (req.headers.authorization !== 'Bearer ' + required) {
      res.writeHead(401).end('Invalid API Key');
      return;
    }
    const model = 'qwen-fixture';
    if (req.url === '/health' && !ready) return res.writeHead(503).end('{"status":"loading model"}');
    if (req.url === '/health') return res.end('{"status":"ok"}');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: model, meta: { n_ctx: 131072 } }] }));
    if (req.url.startsWith('/props?')) return res.end('{"default_generation_settings":{"n_ctx":131072}}');
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const tool = { id: 'tc', type: 'function', function: { name: 'fixture.read', arguments: '{"path":"пример.txt"}' } };
    const toolRequested = body.tools?.[0]?.function?.name === 'fixture.read' && !body.messages.some(({ role }) => role === 'tool');
    if (!body.stream) return res.end(JSON.stringify({ choices: [{ message: { content: 'Ответ' } }] }));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const delta = toolRequested ? { tool_calls: [{ ...tool, index: 0 }] } : { content: 'Ответ' };
    res.end('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: toolRequested ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  const reservation = http.createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  t.after(() => server.close());
  let launches = 0;
  let failLaunch = false;
  let processHandle;
  t.mock.method(require('node:child_process'), 'spawn', (file, args, options) => {
    assert.equal(args[1], 'Ubuntu-24.04');
    if (args.at(-1).startsWith('pid=')) {
      assert.equal(file, 'wsl');
      const probe = new EventEmitter();
      probe.stdout = new PassThrough();
      probe.stderr = new PassThrough();
      queueMicrotask(() => probe.emit('close', 3));
      return probe;
    }
    assert.equal(file, 'wsl.exe');
    assert.deepEqual(args.slice(0, 6), ['-d', 'Ubuntu-24.04', '--cd', '~', '--exec', 'env']);
    assert.equal(args.at(-1), '/home/user/launch-fixture');
    assert.doesNotMatch(args.join(' '), /fixture-bearer/);
    launches++;
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.unref = () => {};
    processHandle = child;
    if (failLaunch) {
      fs.writeSync(options.stdio[2], 'Ошибка из Ubuntu\n');
      queueMicrotask(() => child.emit('close', 23));
    }
    else server.listen(port, '127.0.0.1');
    return child;
  });

  const profile = validate({ type: 'wsl', name: 'WSL fixture', distro: 'Ubuntu-24.04', executable: '/home/user/launch-fixture',
    port, modelId: 'qwen-fixture', readyTimeoutSec: 8, keyRef: 'legacy' });
  const legacy = { apiKey: required };
  const file = path.join(temp, 'config', 'config.json');
  fs.mkdirSync(path.dirname(file));
  function write(key = '') {
    fs.writeFileSync(file, JSON.stringify({ engine: { ...effective(profile, legacy), apiKey: key },
      engineProfiles: { active: 'profile', entries: { profile }, legacy } }));
  }
  write(); // Active config saved with an empty key by an older version.
  const engine = require(path.join(temp, 'core', 'engine'));
  const api = require(path.join(temp, 'core', 'engine-http'));
  const llm = require(path.join(temp, 'core', 'llm'));
  const supervisor = require(path.join(temp, 'core', 'supervisor'));
  assert.equal((await engine.start()).status.ctx, 131072);
  assert.equal(launches, 1);
  assert.equal(await engine.health(), true);
  assert.equal(await llm.health(), true);
  assert.equal((await llm.listModels()).data[0].id, 'qwen-fixture');
  assert.equal((await api.get(api.current(), '/props?model=qwen-fixture', 1000)).data.default_generation_settings.n_ctx, 131072);
  const messages = [{ role: 'user', content: 'Привет' }];
  assert.equal((await llm.chatComplete(messages)).content, 'Ответ');
  assert.equal((await llm.chatStream(messages)).content, 'Ответ');
  const tools = [{ type: 'function', function: { name: 'fixture.read', parameters: { type: 'object' } } }];
  assert.deepEqual((await llm.chatStream(messages, { tools })).toolCalls,
    [{ id: 'tc', name: 'fixture.read', arguments: { path: 'пример.txt' } }]);

  const { createAgent } = require(path.join(temp, 'core', 'agent'));
  const executed = [];
  const agent = createAgent({ llm: { chatComplete: llm.chatStream }, tools: {
    openai: () => tools,
    async call(name, args) { executed.push({ name, args }); return { ok: true, result: 'Файл прочитан' }; },
  } });
  assert.equal((await agent.run({ prompt: 'Прочитай пример.txt' })).ok, true);
  assert.deepEqual(executed, [{ name: 'fixture.read', args: { path: 'пример.txt' } }]);

  required = 'rotated-fixture';
  await assert.rejects(llm.chatStream(messages), { code: 'ENGINE_AUTH_REQUIRED' });
  const after401 = calls.length;
  assert.equal((await engine.status()).code, 'ENGINE_AUTH_REQUIRED');
  assert.equal((await engine.start({ force: true })).status.code, 'ENGINE_AUTH_REQUIRED');
  supervisor.writeState({ desired: 'on', managed: true, restarts: 0 });
  await supervisor.tick();
  assert.equal(supervisor.readState().restarts, 0);
  assert.equal(await llm.health(), false);
  await assert.rejects(llm.chatComplete(messages), { code: 'ENGINE_AUTH_REQUIRED' });
  assert.equal(calls.length, after401);
  assert.equal(launches, 1);
  write(required);
  assert.equal((await engine.status()).modelLoaded, true);
  assert.equal((await llm.chatComplete(messages)).content, 'Ответ');
  assert.equal(launches, 1);

  processHandle.emit('close', 0);
  assert.equal((await engine.status()).owned, false);
  ready = false;
  assert.equal((await engine.status()).loading, true);
  setTimeout(() => { ready = true; }, 250);
  const external = await engine.start();
  assert.equal(external.reused, true);
  assert.equal(external.status.modelLoaded, true);
  assert.equal(external.status.owned, false);
  assert.equal(launches, 1);
  await new Promise((resolve) => server.close(resolve));
  failLaunch = true;
  const started = Date.now();
  await assert.rejects(engine.start(), /с кодом 23/);
  assert.ok(Date.now() - started < 4500);
  assert.equal(engine.readState().wslLease, undefined);
  const journal = fs.readFileSync(path.join(temp, 'data', 'llama-server.log'), 'utf8');
  assert.match(journal, /Запуск WSL Ubuntu-24.04/);
  assert.match(journal, /с кодом 23/);
  assert.match(journal, /Ошибка из Ubuntu/);
  assert.doesNotMatch(journal, /fixture-bearer|rotated-fixture/);
});

test('Windows DPAPI key survives serialisation and does not become a raw engine field', { skip: process.platform !== 'win32' }, () => {
  const key = 'fixture-only-not-a-real-key';
  const profile = validate({ type: 'wsl', name: 'WSL', distro: 'Ubuntu', executable: '/home/user/launch', keyRef: 'profile' });
  const config = { engine: effective(profile, {}), engineProfiles: {
    active: 'p', entries: { p: profile }, credentials: { p: protect(key) },
  } };
  const serialized = JSON.stringify(config);
  assert.ok(!serialized.includes(key));
  assert.equal(resolve(JSON.parse(serialized)).apiKey, key);
  assert.equal(resolve({ ...config, engineProfiles: { ...config.engineProfiles, credentials: {} } }).apiKey, '');
});
