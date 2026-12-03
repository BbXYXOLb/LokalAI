'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { createWorkspace, inspect, modelMetrics, attachmentPreviews, safeHistory } = require('../main/workspace');
const config = require('../core/config');
const llm = require('../core/llm');

test('usage запроса, контекст и prompt cache остаются отдельными метриками', () => {
  const actual = modelMetrics({
    usage: { prompt_tokens: 819, completion_tokens: 12, total_tokens: 831 },
    serverTimings: { prompt_n: 9, cache_n: 810, predicted_n: 12, predicted_ms: 300, predicted_per_second: 40, prompt_per_second: 10 },
    timing: { ttft: 225, ms: 542 },
  }, 4096);
  assert.equal(actual.total, 831);
  assert.equal(actual.occupied, 831);
  assert.equal(actual.cached, 810);
  assert.equal(actual.generationRate, 40);
  assert.equal(actual.reserve, 4096);
  assert.equal(actual.ttft, 225);
  assert.equal(modelMetrics({ usage: { prompt_tokens: 500, completion_tokens: 30 } }).occupied, null);
  assert.equal(modelMetrics({ timing: { tokPerSec: 99 } }).generationRate, null);
});

test('маскирование параметров, результатов и старой истории', () => {
  const preview = inspect({ nested: { apiKey: 'private value', headers: { Cookie: 'session=abc' } }, cmd: '--password "several words here"' });
  assert.match(preview.text, /\*\*\*/);
  assert.doesNotMatch(preview.text, /private value|session=abc|several words here/);
  assert.equal(inspect('x'.repeat(1000), 100).clipped, true);
  const history = safeHistory([{ meta: { agent: { steps: [{ summary: 'Bearer super-secret-123' }] } } }]);
  assert.doesNotMatch(history[0].meta.agent.steps[0].summary, /super-secret/);
  assert.deepEqual(attachmentPreviews([{ src: 'data:image/svg+xml;base64,AAAA' }, { src: 'data:image/png;base64,AAAA' }]), []);
});

test('локальные действия требуют подтверждения и отменяются перед вызовом', async (t) => {
  // Тест ожидает режим «подтверждение» по умолчанию: на время прогона
  // отключаем пользовательскую политику инструментов и восстанавливаем её.
  const policyPath = path.join(config.ROOT, 'data', 'workspace-tool-policy.json');
  const previousPolicy = fs.existsSync(policyPath) ? fs.readFileSync(policyPath, 'utf8') : null;
  t.after(() => {
    if (previousPolicy === null) { try { fs.unlinkSync(policyPath); } catch { /* не создавалось */ } }
    else fs.writeFileSync(policyPath, previousPolicy, 'utf8');
  });
  if (previousPolicy !== null) fs.unlinkSync(policyPath);
  const journal = [];
  let answer = 0;
  let calls = 0;
  let modal;
  const registry = {
    get: () => ({ description: 'Запись файла' }),
    call: async () => { calls++; return { ok: true, result: { token: 'result-token' } }; },
  };
  const owner = { isDestroyed: () => false, isVisible: () => true };
  const workspace = createWorkspace({
    getRegistry: () => registry,
    emit: (channel, data) => journal.push([channel, data]),
    getWindow: () => owner,
    dialog: { async showMessageBox(window, options) { modal = options; return { response: answer }; } },
  });
  const turn = workspace.turn(1);
  const ctrl = new AbortController();
  const tools = turn.tools(registry, ctrl.signal);
  const args = { path: 'demo.txt', password: 'approval-secret' };
  assert.equal((await tools.call('fs.write', args)).ok, false);
  assert.equal(calls, 0);
  assert.match(modal.detail, /demo.txt/);
  assert.doesNotMatch(modal.detail, /approval-secret/);
  answer = 1;
  assert.equal((await tools.call('fs.write', args)).ok, true);
  assert.equal(calls, 1);
  ctrl.abort();
  assert.equal((await tools.call('fs.write', args)).ok, false);
  assert.equal(calls, 1);
  const states = turn.snapshot().journal.map((entry) => entry.state);
  assert.deepEqual(states, ['running', 'approval', 'denied', 'running', 'approval', 'done', 'running', 'stopped']);
  assert.doesNotMatch(JSON.stringify(journal), /approval-secret|result-token/);
});

test('SSE принимает раздельные байты UTF-8, tool calls и измерения llama-server', async () => {
  const wire = [];
  const server = createServer(async (req, res) => {
    const pieces = [];
    for await (const part of req) pieces.push(part);
    wire.push(JSON.parse(Buffer.concat(pieces)));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const pack = (value) => Buffer.from('data: ' + JSON.stringify(value) + '\n\n');
    const content = pack({ choices: [{ delta: { content: 'текст', reasoning_content: 'мысль' } }] });
    const split = content.indexOf(Buffer.from('т')) + 1;
    res.write(content.subarray(0, split));
    await new Promise((resolve) => setTimeout(resolve, 20));
    res.write(content.subarray(split));
    res.write(pack({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'slot-1', function: { name: 'fs.read', arguments: '{"path":"demo.txt"}' } }] } }] }));
    res.write(pack({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 4 }, timings: { cache_n: 8, prompt_n: 3, predicted_n: 4, predicted_per_second: 32 } }));
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const engine = config.getConfig().engine;
  const snapshot = { host: engine.host, port: engine.port };
  engine.host = '127.0.0.1';
  engine.port = server.address().port;
  try {
    const samples = [];
    const result = await llm.chatStream([{ role: 'user', content: 'Задача' }], {
      tools: [{ type: 'function', function: { name: 'fs.read' } }],
      onWorkspaceMetrics: (sample) => samples.push(sample),
    });
    assert.equal(result.content, 'текст');
    assert.equal(result.reasoning, 'мысль');
    assert.deepEqual(result.toolCalls, [{ id: 'slot-1', name: 'fs.read', arguments: { path: 'demo.txt' } }]);
    assert.equal(result.serverTimings.predicted_per_second, 32);
    assert.ok(Number.isFinite(result.timing.ttft));
    assert.equal(samples.at(-1).usage.prompt_tokens, 11);
    assert.equal(wire[0].timings_per_token, true);
  } finally {
    Object.assign(engine, snapshot);
    server.close();
  }
});
