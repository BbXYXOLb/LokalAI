'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:https');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createAgent } = require('../core/agent');
const { createRegistry } = require('../core/tools/registry');
const network = require('../core/model-network');
const { createDelegation, route } = require('../core/provider-delegation');

test('external providers run in parallel with local tools and preserve task state', { timeout: 15000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lokalai-provider-test-'));
  const file = path.join(dir, 'tasks.sqlite');
  const cert = path.join(dir, 'cert.pem');
  const key = path.join(dir, 'key.pem');
  const token = 'TEST-TIMEWEB-MOCK-KEY-38';
  const previous = process.env.TIMEWEB_AI_TOKEN;
  process.env.TIMEWEB_AI_TOKEN = token;
  const wire = [];
  const held = new Map();
  let server;
  let service;
  let allowed = true;
  async function until(fn) {
    for (let i = 0; i < 200; i++) {
      const result = fn();
      if (result) return result;
      await delay(10);
    }
    assert.fail('Не дождались события mock-провайдера');
  }

  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=LokalAI Mock',
      '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    const ca = readFileSync(cert);
    server = createServer({ cert: ca, key: readFileSync(key) }, async (req, res) => {
      const body = [];
      for await (const chunk of req) body.push(chunk);
      const data = JSON.parse(Buffer.concat(body));
      const text = data.messages.at(-1).content;
      wire.push({ url: req.url, data });
      if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
      if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(401).end('secret ' + token);
      if (text === 'rate limited') return res.writeHead(429).end('private API response');
      function reply() {
        const content = 'ответ ' + text + ' ' + token;
        const reasoning_content = 'проверка';
        const usage = { total_tokens: 12 };
        if (!data.stream) return res.end(JSON.stringify({ choices: [{ message: { content, reasoning_content } }], usage }));
        const frame = (value) => 'data: ' + JSON.stringify(value) + '\n\n';
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(frame({ choices: [{ delta: { content: content.slice(0, -4), reasoning_content } }] }));
        res.end(frame({ choices: [{ delta: { content: content.slice(-4) } }] }) + frame({ choices: [], usage }) + 'data: [DONE]\n\n');
      }
      if (!text.startsWith('hold ')) return reply();
      held.set(text, { reply, res });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const definition = { id: 'deepseek', contextSize: 131072, model: 'mock-reasoner', keyEnv: 'TIMEWEB_AI_TOKEN',
      url: 'https://127.0.0.1:' + server.address().port + '/v1/chat/completions/' };
    const settings = network.validateSettings({ providers: [definition], maxProviderRequests: 6, maxConcurrentTasks: 2 });
    const open = () => createDelegation({ file, settings: () => settings, authorize: () => allowed,
      resolve: (cfg, id) => ({ ...network.provider(cfg, id), ca }) });
    service = open();
    assert.equal(service.redact(undefined), '');
    assert.equal(service.redact(token), '[скрыто]');
    assert.throws(() => network.validateSettings({ providers: [{ ...definition, url: 'http://example.com/v1' }] }), /HTTPS/);
    assert.deepEqual(route('@DeepSeek Вопрос'), { id: 'deepseek', text: 'Вопрос' });
    assert.deepEqual(route('@local Продолжи'), { id: 'local', text: 'Продолжи' });
    assert.equal(route('Напиши @deepseek'), null);
    const streamed = [];
    const direct = await service.direct('deepseek', 'Привет ' + token, { stream: true, onDelta: (piece) => streamed.push(piece) });
    assert.equal(direct.reasoning, 'проверка');
    assert.equal(direct.usage.total_tokens, 12);
    assert.doesNotMatch(streamed.join('') + JSON.stringify(direct) + JSON.stringify(wire), /TEST-TIMEWEB-MOCK-KEY-38/);
    assert.equal(streamed.join(''), direct.content);
    assert.equal(wire[0].data.messages.length, 2);
    assert.equal(wire[0].data.tools, undefined);
    assert.equal(wire[0].data.stream, true);
    assert.equal(wire[0].url, '/v1/chat/completions');
    assert.equal((await service.direct('deepseek', 'test', { check: true })).content.includes('test'), true);
    const long = 'Техническое задание:\n' + 'a'.repeat(99970) + '\nконец';
    await service.turn('plan').plan('deepseek', long);
    assert.equal(wire.at(-1).data.messages.at(-1).content, long);
    assert.match(wire.at(-1).data.messages[0].content, /JSON.*field.*value/);
    const previousWindow = settings.providers[0].contextSize;
    settings.providers[0].contextSize = 4096;
    const beforeBudget = wire.length;
    await assert.rejects(service.turn('small-window').plan('deepseek', long), { code: 'INPUT_BUDGET' });
    assert.equal(wire.length, beforeBudget);
    settings.providers[0].contextSize = previousWindow;
    delete process.env.TIMEWEB_AI_TOKEN;
    await assert.rejects(service.direct('deepseek', 'test'), /TIMEWEB_AI_TOKEN/);
    process.env.TIMEWEB_AI_TOKEN = 'incorrect';
    await assert.rejects(service.direct('deepseek', 'test'), /HTTP 401/);
    assert.match(service.providers()[0].lastError, /401/);
    process.env.TIMEWEB_AI_TOKEN = token;
    allowed = false;
    const before = wire.length;
    await assert.rejects(service.direct('deepseek', 'личная переписка'), /отклонена/);
    assert.equal(wire.length, before);
    allowed = true;

    const failed = createRegistry().addMany(service.turn('failed-dialog').tools);
    const rateLimited = await failed.call('delegate.submit', { provider: 'deepseek', text: 'rate limited' });
    const failedTask = await until(() => service.list('failed-dialog').find(({ status }) => status === 'failed'));
    assert.equal(failedTask.task_id, rateLimited.result.task_id);
    assert.match(failedTask.error, /HTTP 429/);
    assert.doesNotMatch(failedTask.error, /private API response/);

    const scope = 'dialog-A';
    const turn = service.turn(scope);
    let localWorked = false;
    const registry = createRegistry().addMany([...turn.tools, {
      name: 'local.work',
      async run() {
        const running = await until(() => held.size === 2 && [...held.values()]);
        assert.equal(running.every(({ res }) => !res.writableEnded), true);
        localWorked = true;
        held.get('hold one').reply();
        await until(() => service.list(scope).some((task) => task.status === 'done'));
        return 'локальное действие завершилось';
      },
    }]);
    const status = (task_id) => registry.call('delegate.status', { task_id }).then(({ result }) => result?.status);
    let finishedId;
    const tool = (name, args) => ({ id: name + '-' + Math.random(), name, arguments: args });
    const send = (name, text) => tool('delegate.' + name, { provider: 'deepseek', text });
    const model = { async chatComplete(messages, options) {
      assert.ok(options.tools.some(({ function: entry }) => entry.name === 'delegate.ask'));
      if (messages.some(({ content }) => content.includes('ответ на вопрос агента'))) return { content: 'итог' };
      const last = messages.at(-1).content;
      if (last.includes('Служебное уведомление LokalAI')) {
        assert.match(last, /"status":"done"/);
        finishedId = JSON.parse(last.slice(last.indexOf('[')))[0].task_id;
        return { toolCalls: [tool('delegate.result', { task_id: finishedId }), send('ask', 'на вопрос агента')] };
      }
      if (last.includes('task_id')) return { toolCalls: [tool('local.work', {})] };
      return { toolCalls: [send('submit', 'hold one'), send('submit', 'hold two'), send('submit', 'hold three')] };
    } };
    const agent = createAgent({ llm: model, tools: registry, takeUpdates: turn.takeUpdates, ackUpdates: turn.ackUpdates });
    assert.equal((await agent.run({ prompt: 'Запусти подзадачи' })).content, 'итог');
    assert.equal(localWorked, true);
    assert.equal(await status(finishedId), 'done');
    const result = (await registry.call('delegate.result', { task_id: finishedId })).result;
    assert.equal(result.result.usage.total_tokens, 12);
    assert.equal(result.tokens, 12);
    assert.doesNotMatch(JSON.stringify(result), /TEST-TIMEWEB-MOCK-KEY-38/);
    const other = createRegistry().addMany(service.turn('dialog-B').tools);
    assert.equal((await other.call('delegate.result', { task_id: finishedId })).ok, false);
    assert.equal(turn.takeUpdates().length, 0);
    assert.equal((await registry.call('delegate.list_tasks', {})).result.length, 3);
    await until(() => held.has('hold three'));

    const running = service.list(scope).filter(({ status }) => status === 'running');
    assert.equal(running.length, 2);
    const cancelled = once(held.get('hold two').res, 'close');
    for (const { task_id } of running) assert.equal((await registry.call('delegate.cancel', { task_id })).result.status, 'cancelled');
    await cancelled;
    assert.ok(service.list(scope).filter((task) => task.status === 'cancelled').length === 2);
    settings.maxProviderRequests = turn.count() + 1;
    const pending = await registry.call('delegate.submit', { provider: 'deepseek', text: 'hold restart' });
    assert.equal(pending.ok, true);
    await until(() => held.has('hold restart'));
    assert.match((await registry.call('delegate.ask', { provider: 'deepseek', text: 'over quota' })).error, /лимит/);
    await service.stop();
    const disk = new DatabaseSync(file);
    // Reproduce the database state left after an abrupt process exit.
    disk.prepare("UPDATE provider_tasks SET status = 'running', finished = NULL WHERE id = ?").run(pending.result.task_id);
    disk.close();
    service = open();
    const restarted = createRegistry().addMany(service.turn(scope).tools);
    assert.equal((await restarted.call('delegate.status', { task_id: pending.result.task_id })).result.status, 'interrupted');
    assert.equal((await restarted.call('delegate.result', { task_id: finishedId })).result.result.usage.total_tokens, 12);
    assert.equal(JSON.stringify(service.providers()).includes(token), false);
  } finally {
    await service?.stop();
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    if (previous === undefined) delete process.env.TIMEWEB_AI_TOKEN;
    else process.env.TIMEWEB_AI_TOKEN = previous;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
