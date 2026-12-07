'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { textError, ipcError } = require('../core/input-budget');

test('local tokenizer counts the templated input with history, tools and response reserve', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lokalai-long-budget-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  fs.cpSync(path.join(__dirname, '../core'), path.join(temp, 'core'), { recursive: true });
  const calls = [];
  let requiredTokens = 13000;
  const server = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer fixture-only');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks));
    calls.push({ url: req.url, input });
    if (req.url === '/apply-template') return res.end('{"prompt":"template fixture"}');
    if (req.url === '/tokenize') return res.end(JSON.stringify({ tokens: Array(requiredTokens).fill(1) }));
    if (req.url === '/v1/chat/completions') return res.end('{"choices":[{"message":{"content":"Готово"}}]}');
    return res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  fs.mkdirSync(path.join(temp, 'config'));
  fs.writeFileSync(path.join(temp, 'config/config.json'), JSON.stringify({ engine: {
    host: '127.0.0.1', port: server.address().port, apiKey: 'fixture-only', contextSize: 16384, modelId: 'fixture',
  } }));
  const llm = require(path.join(temp, 'core/llm'));
  const long = ' '.repeat(2) + 'x'.repeat(49996) + '\n!';
  const messages = [{ role: 'system', content: 'Системный промпт' },
    { role: 'user', content: 'История' }, { role: 'assistant', content: 'Ответ' }, { role: 'user', content: long }];
  const tools = [{ type: 'function', function: { name: 'fixture' } }];
  assert.equal((await llm.chatComplete(messages, { tools, maxTokens: 2000, reserveTokens: 3000 })).content, 'Готово');
  assert.deepEqual(calls.map(({ url }) => url), ['/apply-template', '/tokenize', '/v1/chat/completions']);
  assert.deepEqual(calls[0].input.messages, messages);
  assert.deepEqual(calls[0].input.tools, tools);
  assert.equal(calls.at(-1).input.messages.at(-1).content, long);
  requiredTokens = 14000;
  await assert.rejects(llm.chatComplete(messages, { tools, reserveTokens: 3000 }), { code: 'INPUT_BUDGET' });
  assert.equal(calls.filter(({ url }) => url === '/v1/chat/completions').length, 1);
});

test('UTF-8 request and text protection remain independent of model capacity', () => {
  assert.equal(textError('я'.repeat(100000)), null);
  assert.match(textError('я'.repeat(524289)), /1 МиБ/);
  assert.match(ipcError({ content: 'я'.repeat(4194305) }), /8 МиБ/);
});
