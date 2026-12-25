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
    if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: ['completion', 'tools'] }));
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

test('Ollama capabilities drive tool, thinking and image options and recover from an inaccurate /api/show', async () => {
  const calls = [];
  const probes = [];
  const offered = ['plain', 'native', 'stale'];
  let invalidJson = false;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (req.url === '/api/show') {
      probes.push(body.model);
      assert.deepEqual(Object.keys(body), ['model']);
      return res.end(JSON.stringify({ capabilities: offered.slice(1).includes(body.model)
        ? ['completion', 'tools', 'thinking', 'vision'] : ['completion'],
        template: body.model === 'native' ? '{{ if .Tools }}{{ end }}' : '{{ .Prompt }}',
        model_info: { 'tokenizer.chat_template': '{{ messages }}' },
      }));
    }
    assert.equal(req.url, '/v1/chat/completions');
    calls.push(body);
    if (body.model === 'stale' && body.tools) {
      res.writeHead(400);
      return res.end('{"error":"stale does not support tools"}');
    }
    const content = body.response_format ? JSON.stringify({
      answer: '', calls: [{ name: invalidJson ? 'terminal.evil' : 'fs.read', arguments: { path: 'example.txt' } }],
    }) : 'Текстовый ответ';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    return res.end('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  const settings = config.getConfig().engine;
  const original = { ...settings };
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    Object.assign(settings, { backend: 'ollama', host: '127.0.0.1', port: server.address().port, apiKey: '' });
    const tools = [{ type: 'function', function: { name: 'fs.read',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }];
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'Проверка' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }];
    const send = (model) => llm.chatStream(messages, { model, tools, thinking: 'off' });
    assert.equal((await send('plain')).content, 'Текстовый ответ');
    assert.equal(calls.at(-1).tools, undefined);
    assert.equal(calls.at(-1).reasoning_effort, undefined);
    assert.equal(calls.at(-1).messages[0].content, 'Проверка');

    await send('native');
    const { capabilities } = require('../core/ollama');
    assert.deepEqual((await capabilities(settings, 'native')).template, { available: true, embedded: true, toolMarkers: true });
    assert.equal((await capabilities(settings, 'plain')).template.toolMarkers, false);
    assert.ok(calls.at(-1).tools.length);
    assert.equal(calls.at(-1).reasoning_effort, 'none');
    assert.ok(Array.isArray(calls.at(-1).messages[0].content));

    assert.equal((await send('stale')).content, 'Текстовый ответ');
    assert.ok(calls.at(-2).tools);
    assert.equal(calls.at(-1).tools, undefined);
    const count = calls.length;
    await send('stale');
    assert.equal(calls.length, count + 1);
    assert.deepEqual(probes, offered);

    await assert.rejects(llm.chatStream(messages, { model:'plain', tools, requireTools:true }), { code:'TOOLS_UNSUPPORTED' });
    settings.structuredTools = true;
    const many = Array.from({length:105}, (_,i)=>({type:'function', function:{name:'operation_'+i,
      description:'test', parameters:{type:'object',properties:{}}}})).concat(tools);
    let wire;
    await llm.chatStream(messages, { model:'plain', tools:many, onCatalog: value=>{wire=value;} });
    assert.equal(wire.adapter, 'ollama-json');
    assert.equal(wire.names.length,106);
    assert.ok(calls.at(-1).messages[0].content.includes('operation_104'));
    assert.ok(calls.at(-1).messages[0].content.includes('fs.read'));
    assert.doesNotMatch(JSON.stringify(wire), /пример|data:image/);
    const structured = await send('plain');
    assert.deepEqual(calls.at(-1).response_format, { type: 'json_object' });
    assert.equal(calls.at(-1).tools, undefined);
    assert.equal(structured.toolCalls[0].name, 'fs.read');
    assert.deepEqual(structured.toolCalls[0].arguments, { path: 'example.txt' });
    invalidJson = true;
    await assert.rejects(send('plain'), /Failed to parse tool call arguments as JSON/);
  } finally {
    for (const key of Object.keys(settings)) if (!Object.hasOwn(original, key)) delete settings[key];
    Object.assign(settings, original);
    server.close();
    server.closeAllConnections();
  }
});

test('managed Docker replacement preserves mounts, GPU and ports and restores failed startup', async () => {
  const { replace } = require('../core/ollama-docker-update');
  const original = 'a'.repeat(64);
  const next = 'b'.repeat(64);
  const name = 'lokalai-ollama';
  const calls = [];
  const before = {
    Id: original, Image: 'sha256:' + 'c'.repeat(64), State: { Running: true },
    Config: { Labels: { 'app.lokalai.managed': 'ollama' }, Env: ['OLLAMA_CONTEXT_LENGTH=8192'] },
    HostConfig: { NetworkMode: 'bridge', RestartPolicy: { Name: 'unless-stopped' },
      Mounts: [{ Type: 'volume', Source: 'lokalai-ollama-models', Target: '/root/.ollama' }],
      DeviceRequests: [{ Driver: 'nvidia', Count: -1 }],
      PortBindings: { '11434/tcp': [{ HostIp: '127.0.0.1', HostPort: '11435' }] } },
    Mounts: [{ Type: 'volume', Name: 'lokalai-ollama-models', Destination: '/root/.ollama' }],
  };
  const api = async (method, route, data) => {
    calls.push({ method, route, data });
    if (method === 'GET') return before;
    if (route.startsWith('/containers/create')) return { Id: next };
  };
  const image = 'sha256:' + 'd'.repeat(64);
  const run = (isReady) => replace({
    name, port: 11435, api, pull: async () => image, models: async () => ['retained:latest'],
    ready: async (models) => { assert.deepEqual(models, ['retained:latest']); return isReady; },
  });
  assert.equal(await run(true), 'updated');
  assert.deepEqual(calls[1].data.HostConfig, before.HostConfig);
  assert.deepEqual(calls[1].data.Env, before.Config.Env);
  assert.equal(calls[1].data.Image, image);
  assert.match(calls.at(-1).route, /\/update$/);

  calls.length = 0;
  await assert.rejects(run(false), /Прежний контейнер восстановлен/);
  assert.deepEqual(calls.slice(-3).map(({ method, route }) => [method, route]), [
    ['DELETE', '/containers/' + next + '?force=true'],
    ['POST', '/containers/' + original + '/rename?name=' + name],
    ['POST', '/containers/' + original + '/start'],
  ]);
});
