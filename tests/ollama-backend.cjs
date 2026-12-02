'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { test } = require('node:test');
const config = require('../core/config');
const engine = require('../core/engine');
const llm = require('../core/llm');

test('Ollama honors the selected model and interoperates with the local streaming client', async () => {
  let models = [];
  let request;
  const server = createServer(async (req, res) => {
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: models.map((name) => ({ name })) }));
    assert.equal(req.url, '/v1/chat/completions');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    request = JSON.parse(raw);
    const name = request.tools[0].function.name;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Hello',
      tool_calls: [{ index: 0, id: 'call-1', function: { name, arguments: '{}' } }] } }] }) + '\n\ndata: [DONE]\n\n');
  });
  const settings = config.getConfig().engine;
  const original = { ...settings };
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    Object.assign(settings, { backend: 'ollama', host: '127.0.0.1', port: server.address().port, apiKey: '', modelId: '' });
    assert.equal(engine.currentMode(), 'ollama');
    assert.equal((await engine.status()).running, true);
    assert.equal((await engine.status()).modelLoaded, false);
    assert.equal(await llm.health(), false);
    await assert.rejects(llm.chatStream([{ role: 'user', content: 'Test' }]), /Выберите/);

    models = ['older:latest', 'qwen2.5:3b'];
    settings.modelId = 'qwen2.5:3b';
    const status = await engine.status();
    assert.equal(status.model, settings.modelId);
    assert.deepEqual(status.models, models);
    assert.equal(await llm.health(), true);
    const result = await llm.chatStream([{ role: 'user', content: 'Test' }], {
      tools: [{ type: 'function', function: { name: 'fs.list', parameters: { type: 'object' } } }],
      onWorkspaceMetrics() {},
    });
    assert.equal(result.content, 'Hello');
    assert.equal(result.toolCalls[0].name, 'fs.list');
    assert.equal(request.model, 'qwen2.5:3b');
    assert.match(request.tools[0].function.name, /^[a-zA-Z0-9_-]+$/);
    assert.equal(request.timings_per_token, undefined);
  } finally {
    delete settings.backend;
    Object.assign(settings, original);
    server.close();
    server.closeAllConnections();
  }
});

test('Hugging Face GGUF links select the exact file and stream download progress', async () => {
  const { huggingFaceModel, pullHuggingFace } = require('../core/ollama');
  const link = 'https://huggingface.co/owner/model-GGUF/blob/main/Model-IQ3_S.gguf?download=true';
  assert.equal(huggingFaceModel('https://hf.co/owner/model-GGUF/tree/main'), 'hf.co/owner/model-GGUF');
  assert.equal(huggingFaceModel(link), 'hf.co/owner/model-GGUF:Model-IQ3_S.gguf');
  assert.throws(() => huggingFaceModel('https://huggingface.co.example.org/owner/repo'));
  assert.throws(() => huggingFaceModel(link.replace('/main/', '/another-branch/')));
  let body;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    body = JSON.parse(raw);
    res.write('{"status":"pulling","completed":5');
    res.end(',"total":10}\n{"status":"success"}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const progress = [];
    const model = await pullHuggingFace({ host: '127.0.0.1', port: server.address().port }, link,
      { onProgress: (frame) => progress.push(frame) });
    assert.deepEqual(body, { model, stream: true });
    assert.equal(progress[0].percent, 50);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('Ollama Library accepts model tags and rejects third-party URLs or filesystem paths', () => {
  const { libraryModel } = require('../core/ollama');
  assert.equal(libraryModel(' qwen2.5:3b-instruct-q4_K_M '), 'qwen2.5:3b-instruct-q4_K_M');
  for (const invalid of ['https://example.test/model', 'a/b', '../model', 'qwen:tag with spaces']) {
    assert.throws(() => libraryModel(invalid), /Ollama Library/);
  }
});
