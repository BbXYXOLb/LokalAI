'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const { createServer } = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { getConfig } = require('../core/config');
const llm = require('../core/llm');
const remote = require('../core/remote-control');

async function listening(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
function close(server) {
  if (!server) return;
  server.close();
  server.closeAllConnections();
}

test('remote control streams authenticated LAN chat, validates requests and cancels upstream', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lokalai-remote-test-'));
  const cert = path.join(dir, 'cert.pem');
  const key = path.join(dir, 'key.pem');
  const env = {
    LOKALAI_TEST_REMOTE_CERT: cert,
    LOKALAI_TEST_REMOTE_KEY: key,
    LOKALAI_TEST_REMOTE_TOKEN: 'test-only-lokalai-remote-token-for-local-tests',
    LOKALAI_TEST_REMOTE_WRONG: 'test-only-wrong-lokalai-remote-token-not-for-production',
  };
  const previous = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  const engine = getConfig().engine;
  const local = { host: engine.host, port: engine.port, modelId: engine.modelId };
  const wire = [];
  let host;
  let model;
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=LokalAI Test', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    Object.assign(process.env, env);
    let resolveCancelled;
    const cancelled = new Promise((resolve) => { resolveCancelled = resolve; });
    model = createServer(async (req, res) => {
      if (req.url === '/health') return res.end('{"status":"ok"}');
      const buffers = [];
      for await (const chunk of req) buffers.push(chunk);
      const request = JSON.parse(Buffer.concat(buffers));
      wire.push(request);
      const frame = (value) => 'data: ' + JSON.stringify(value) + '\n\n';
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (request.messages.at(-1).content === 'Отмена') {
        res.once('close', resolveCancelled);
        res.write(frame({ choices: [{ delta: { content: 'Часть ответа' } }] }));
        return;
      }
      res.write(frame({ choices: [{ delta: { reasoning_content: 'Анализ' } }] }));
      res.write(frame({ choices: [{ delta: { content: 'Ответ хоста' } }] }));
      return res.end(frame({ choices: [], usage: { total_tokens: 8 } }) + 'data: [DONE]\n\n');
    });
    Object.assign(engine, { host: '127.0.0.1', port: await listening(model), modelId: 'actual-host-model' });
    const reservation = createServer();
    const port = await listening(reservation);
    await new Promise((resolve) => reservation.close(resolve));
    const hostSettings = remote.validateSettings({ mode: 'host', host: '127.0.0.1', port,
      tokenEnv: 'LOKALAI_TEST_REMOTE_TOKEN', certEnv: 'LOKALAI_TEST_REMOTE_CERT', keyEnv: 'LOKALAI_TEST_REMOTE_KEY' });
    host = await remote.startHost(hostSettings);
    const client = remote.validateSettings({ mode: 'client', url: 'https://127.0.0.1:' + port,
      tokenEnv: 'LOKALAI_TEST_REMOTE_TOKEN', caEnv: 'LOKALAI_TEST_REMOTE_CERT' });
    assert.equal(await remote.check(client), true);
    await assert.rejects(remote.check({ ...client, tokenEnv: 'LOKALAI_TEST_REMOTE_WRONG' }), /401/);
    await assert.rejects(remote.check({ ...client, caEnv: '' }), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    assert.throws(() => remote.validateSettings({ ...client, url: 'https://8.8.8.8:9444' }), /частным IPv4/);

    const provider = remote.clientProvider(client);
    const messages = [{ role: 'user', content: 'Привет' }, { role: 'assistant', content: 'Здравствуй' },
      { role: 'user', content: 'Как дела?' }];
    assert.throws(() => remote.textMessages([{ role: 'user', content: ['not text'] }]), /текстовый запрос/);
    const result = await llm.chatStream(messages, { provider, maxTokens: 9000 });
    assert.equal(result.content, 'Ответ хоста');
    assert.equal(result.reasoning, 'Анализ');
    assert.equal(result.usage.total_tokens, 8);
    assert.deepEqual(wire[0].messages, messages);
    assert.equal(wire[0].model, 'actual-host-model');
    assert.equal(wire[0].max_tokens, 4096);
    assert.equal(wire[0].tools, undefined);

    const blocked = await new Promise((resolve, reject) => {
      const request = https.request(provider.url + '/chat/completions', {
        ca: provider.ca, method: 'POST', headers: { Authorization: 'Bearer ' + provider.apiKey },
      }, (response) => { response.resume(); resolve(response.statusCode); });
      request.on('error', reject);
      request.end(JSON.stringify({ stream: true, messages, tools: [] }));
    });
    assert.equal(blocked, 400);
    assert.equal(wire.length, 1);

    const controller = new AbortController();
    const timeout = AbortSignal.timeout(5000);
    const interrupted = await llm.chatStream([{ role: 'user', content: 'Отмена' }], {
      provider, signal: AbortSignal.any([controller.signal, timeout]), onDelta: () => controller.abort(),
    });
    assert.equal(interrupted.aborted, true);
    await new Promise((resolve, reject) => {
      timeout.addEventListener('abort', () => reject(new Error('Host did not cancel upstream')), { once: true });
      cancelled.then(resolve);
    });
  } finally {
    close(host);
    close(model);
    Object.assign(engine, local);
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fs.rm(dir, { recursive: true, force: true });
  }
});
