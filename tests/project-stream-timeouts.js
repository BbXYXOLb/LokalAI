'use strict';

const { once } = require('node:events');
const { createServer } = require('node:http');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { getConfig } = require('../core/config');
const { chatStream } = require('../core/llm');

test('SSE различает активный поток, тишину, общий лимит, отмену и отказ сервера', async (t) => {
  let scenario = 'active';
  const server = createServer((req, res) => {
    req.resume();
    if (scenario === 'http') {
      res.writeHead(503).end('unavailable');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).flushHeaders();
    if (scenario === 'idle') return;
    if (scenario === 'truncated') {
      res.end('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
      return;
    }
    let count = 0;
    const complete = scenario === 'active';
    const timer = setInterval(() => {
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: String(count++) } }] }) + '\n\n');
      if (complete && count === 12) res.end('data: [DONE]\n\n');
    }, 30);
    res.on('close', () => clearInterval(timer));
  });
  const engine = getConfig().engine;
  const previous = { ...engine };
  t.after(() => {
    Object.assign(engine, previous);
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  Object.assign(engine, { backend: 'llama', host: '127.0.0.1', port: server.address().port });
  const messages = [{ role: 'user', content: 'Проверка' }];
  const send = (opts = {}) => chatStream(messages, { idleTimeoutMs: 180, totalTimeoutMs: 3000, ...opts });
  assert.match((await send()).content, /^012345/);
  scenario = 'idle';
  await assert.rejects(send(), { code: 'LLM_IDLE_TIMEOUT', cancelInitiator: 'idle-timeout' });
  scenario = 'active';
  await assert.rejects(send({ totalTimeoutMs: 125 }), { code: 'LLM_TOTAL_TIMEOUT', cancelInitiator: 'total-timeout' });
  scenario = 'idle';
  const controller = new AbortController();
  const response = send({ signal: controller.signal, idleTimeoutMs: 3000 });
  controller.abort(Object.assign(new Error('pause'), { code: 'STAGE_PAUSE' }));
  assert.equal((await response).cancelInitiator, 'stage-pause');
  scenario = 'truncated';
  await assert.rejects(send(), { code: 'LLM_STREAM_CLOSED' });
  scenario = 'http';
  await assert.rejects(send(), { code: 'LLM_HTTP_ERROR', httpStatus: 503 });
});
