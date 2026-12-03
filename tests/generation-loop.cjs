'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { createLoopDetector } = require('../core/generation-loop');
const { defaults } = require('../core/generation');
const { createAgent } = require('../core/agent');
const { getConfig } = require('../core/config');
const llm = require('../core/llm');

const paragraph = 'Начало. ' + Array.from({ length: 32 }, (_, i) =>
  'Объяснение шага номер ' + i + ' опирается на отдельный факт из истории.').join(' ') + '\n';

test('bounded detector finds a repeating long paragraph across fragmented chunks', () => {
  const detector = createLoopDetector();
  const stream = paragraph.repeat(5);
  let stop = -1;
  for (let i = 0; i < stream.length; i += 13) {
    if (detector.add(stream.slice(i, i + 13))) { stop = i; break; }
  }
  assert.ok(stop > 0 && stop < paragraph.length * 4, 'loop detected before the fourth full paragraph');
});

test('word and punctuation sequences tolerate whitespace changes', () => {
  const pattern = 'The next tool argument contains the same sequence of words and punctuation, from the beginning until the final sentence.';
  const detector = createLoopDetector();
  for (const gap of [' ', '  ', '\t']) detector.add(pattern.replaceAll(' ', gap) + '\n');
  assert.equal(detector.finish(), true);
});

test('streaming loop aborts upstream in each channel without returning partial tools', async () => {
  let channel;
  let closed;
  const server = createServer((req, res) => {
    req.resume();
    const frame = (delta) => res.write('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n');
    frame({ tool_calls: [{ index: 0, id: 'one', function: { name: 'fs.read', arguments: '{"path":' } }] });
    for (let count = 0; count < 4; count++) {
      if (channel === 'tool:0') frame({ tool_calls: [{ index: 0, function: { arguments: paragraph } }] });
      else frame({ [channel === 'reasoning' ? 'reasoning_content' : channel]: paragraph });
    }
    res.once('close', closed);
    // Keep the socket open: the client must cancel before receiving DONE.
  });
  const engine = getConfig().engine;
  const original = { ...engine };
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    Object.assign(engine, { host: '127.0.0.1', port: server.address().port });
    for (channel of ['content', 'reasoning', 'tool:0']) {
      const disconnected = new Promise((resolve) => { closed = resolve; });
      const parent = new AbortController();
      const result = await llm.chatStream([{ role: 'user', content: 'Test' }], {
        detectRepetition: true, signal: parent.signal, timeoutMs: 2000,
      });
      assert.equal(result.finishReason, 'repetition');
      assert.equal(result.loopChannel, channel);
      assert.equal(result.toolCalls, null);
      assert.equal(result.reasoning, '');
      assert.equal(parent.signal.aborted, false, 'retry can reuse the parent turn signal');
      await disconnected;
    }
  } finally {
    Object.assign(engine, original);
    server.close();
    server.closeAllConnections();
  }
});

test('attempts vary sampling, stop within retry budget, and retain correct checkpoint', async () => {
  const options = [];
  const snapshots = [];
  let executed = 0;
  const agent = createAgent({
    generation: { ...defaults, input: 10000, retries: 2 },
    limits: { maxAgentSteps: 10 },
    llm: { async chatComplete(messages, params) {
      options.push(params);
      if (options.length === 1) return { toolCalls: [{ id: 'safe', name: 'fs.read', arguments: {} }] };
      return { finishReason: 'repetition', loopChannel: 'tool:0',
        toolCalls: [{ id: 'invalid', name: 'fs.write', arguments: '{"bad":' }] };
    } },
    onCheckpoint: (messages) => snapshots.push(structuredClone(messages)),
    tools: { openai: () => [], async call() { executed++; return { ok: true, result: 'kept' }; } },
  });
  const result = await agent.run({ prompt: 'Сохрани исходную задачу' });
  assert.equal(executed, 1);
  assert.equal(result.reason, 'generation-loop');
  assert.equal(result.retries, 2);
  assert.equal(result.loopStops, 3);
  assert.notEqual(options[1].temperature, options[2].temperature);
  assert.notEqual(options[2].topP, options[3].topP);
  assert.deepEqual(result.history, snapshots.at(-1));
  assert.equal(result.history.at(-1).tool_call_id, 'safe');
  assert.ok(!JSON.stringify(result.history).includes('invalid'));
});

test('EOF after tool deltas without a terminal frame discards even valid-looking arguments', async () => {
  const server = createServer((req, res) => {
    req.resume();
    res.end('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"x","function":{"name":"fs.write","arguments":"{}"}}]}}]}\n\n');
  });
  const engine = getConfig().engine;
  const original = { ...engine };
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    Object.assign(engine, { host: '127.0.0.1', port: server.address().port });
    const result = await llm.chatStream([{ role: 'user', content: 'test' }], { timeoutMs: 2000 });
    assert.equal(result.finishReason, 'incomplete-tool-call');
    assert.equal(result.toolCalls, null);
  } finally {
    Object.assign(engine, original);
    server.close();
    server.closeAllConnections();
  }
});

test('streaming timeout for reasoning without actions aborts a live socket without cancelling the caller', async (t) => {
  const { createServer } = require('node:http');
  const { once } = require('node:events');
  const { chatStream } = require('../core/llm');
  let closed;
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    let count = 0;
    const timer = setInterval(() => {
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: 'уникальный фрагмент ' + count++ } }] }) + '\n\n');
    }, 3);
    closed = once(res, 'close');
    res.on('close', () => clearInterval(timer));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const engine = getConfig().engine;
  const previous = { ...engine };
  Object.assign(engine, { host: '127.0.0.1', port: server.address().port });
  const controller = new AbortController();
  try {
    const result = await chatStream([{ role: 'user', content: 'Сделай шаг' }], {
      signal: controller.signal, reasoningIdleMs: 35, detectRepetition: false,
    });
    assert.equal(result.finishReason, 'reasoning-limit');
    assert.equal(result.toolCalls, null);
    assert.equal(result.reasoning, '');
    assert.equal(controller.signal.aborted, false);
    await closed;
    await assert.rejects(chatStream([{ role: 'user', content: 'Проверь IPC' }], {
      signal: controller.signal, timeoutMs: 2000, onReasoningDelta() { throw new Error('Renderer callback failed'); },
    }), /Renderer callback failed/);
    await closed;
  } finally { Object.assign(engine, previous); }
});
