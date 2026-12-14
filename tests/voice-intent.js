'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { transcribe, settings } = require('../core/voice');
const { wakeCommand, control, quiet } = require('../renderer/voice-language');
const { readSpec, prompt } = require('../core/intent');
const { createStore } = require('../core/db');

test('custom Russian and English wake names are matched at the start without modifying paths', () => {
  const aliases = ['Квён', 'Квен помощник', 'Jarvis'];
  assert.equal(wakeCommand('Квен помощник, открой D:\\Проекты\\Мой файл', aliases), 'открой D:\\Проекты\\Мой файл');
  assert.equal(wakeCommand('«КВЁН!»', aliases), '');
  assert.equal(wakeCommand('Расскажи о Квёне', aliases), null);
  assert.equal(wakeCommand('Квентин, продолжай', aliases), null);
  assert.equal(wakeCommand('Jarvis: stop task', aliases), 'stop task');
  assert.equal(control('Сколько осталось?'), 'progress');
  assert.equal(control('Покажи план'), 'plan');
  assert.equal(control('Приостанови задачу'), 'pause');
  assert.equal(control('Продолжай!'), 'continue');
  assert.equal(control('Удали файл'), null);
  assert.equal(quiet('23:00', '07:00', new Date(2026, 11, 3, 0, 0)), true);
  assert.equal(quiet('23:00', '07:00', new Date(2026, 11, 3, 10, 0)), false);
});

test('STT submits only bounded WAV to loopback and rejects redirects, invalid replies and aborted input', async () => {
  const wav = Buffer.alloc(46);
  wav.write('RIFF', 0); wav.write('WAVE', 8); wav.writeUInt32LE(16000, 24);
  let requests = 0;
  const transport = async (target, options) => {
    requests++;
    assert.equal(target, 'http://127.0.0.1:8178/inference');
    assert.equal(options.body.get('language'), 'ru');
    assert.equal(options.redirect, 'error');
    options.signal.throwIfAborted();
    assert.equal(options.body.get('file').size, wav.length);
    return new Response(JSON.stringify({ text: ' Квен, продолжай. ' }));
  };
  assert.equal(await transcribe(wav, settings(), { transport }), 'Квен, продолжай.');
  await assert.rejects(() => transcribe(Buffer.alloc(10), settings(), { transport }), /WAV/);
  assert.equal(requests, 1);
  await assert.rejects(() => transcribe(wav, settings(), { transport: () => new Response('bad', { status: 500 }) }), /ошибку/);
  await assert.rejects(() => transcribe(wav, settings(), { transport, signal: AbortSignal.abort() }), /aborted/i);
  assert.throws(() => settings({ port: 'https://example.com' }));
});

test('clarification and TaskSpec keep original scope and validate stage dependencies', () => {
  const context = { project: 'D:\\Работа', permissions: { share: false }, history: [] };
  const draft = readSpec('{"kind":"ambiguous","goal":"Исправить VPN","question":"Сборка или подключение?"}', 'Почини VPN', context);
  assert.equal(draft.original, 'Почини VPN');
  assert.equal(draft.context.permissions.share, false);
  assert.equal(draft.question, 'Сборка или подключение?');
  const answers = [{ question: draft.question, answer: 'Сборка' }];
  const messages = prompt(draft.original, context, answers);
  assert.equal(JSON.parse(messages[1].content).answers.length, 1);
  const compiled = readSpec('{"kind":"development","goal":"Исправить сборку","requirements":["Сохранить текущие настройки"],"stages":[{"title":"Разобрать ошибку","after":[]},{"title":"Проверить сборку","after":[1]}]}', draft.original, context);
  assert.deepEqual(compiled.stages[1].after, [1]);
  assert.throws(() => readSpec('{"kind":"development","goal":"Сборка","stages":[{"title":"Сборка","after":[2]}]}', draft.original, context), /зависимости/);
  assert.throws(() => readSpec('{"kind":"ambiguous","goal":"Сборка"}', draft.original, context), /вопрос/);
  const store = createStore(':memory:');
  try {
    const id = store.createConversation();
    store.saveIntent(id, { workspaceId: 'проект', answers, spec: compiled });
    assert.equal(store.getIntent(id).spec.original, 'Почини VPN');
    store.clearIntent(id);
    assert.equal(store.getIntent(id), null);
  } finally { store.close(); }
});

test('request routing separates chat, direct operations, plan submission and continuation', () => {
  const { requestRoute, shouldPlan } = require('../core/orchestrator');
  for (const [command, route] of [
    ['Объясни, как работает компилятор', 'chat'], ['Привет!', 'chat'],
    ['Пожалуйста, создай файл с описанием проекта', 'action'],
    ['Создай файл с текстом «сначала это затем другое»', 'action'],
    ['Исправь опечатку в notes.md', 'action'], ['Покажи содержимое каталога', 'action'], ['Что находится в рабочей папке?', 'action'],
    ['Переведи выделенный текст', 'action'], ['Продолжи этап', 'resume'],
    ['Разработай приложение', 'project'], ['Проверь данные, затем построй отчёт', 'project'],
    ['Почини подключение', 'clarify'],
  ]) {
    assert.equal(requestRoute(command), route, command);
    assert.equal(shouldPlan('auto', command), route === 'project');
  }
  assert.equal(shouldPlan('auto', 'Подготовь отчёт', 'multi-step'), true);
  assert.equal(shouldPlan('auto', 'Разработай проект', 'action'), false);
});

test('intent diagnostics distinguish JSON, schema, transport and interrupted generation', () => {
  const { failure } = require('../core/intent');
  function reject(content) {
    try { readSpec(content, 'test', {}); }
    catch (error) { return failure('spec', error, { content, finishReason:'stop' }); }
    assert.fail('invalid response accepted');
  }
  const syntax = reject('{"kind":');
  assert.equal(syntax.parsing, 'error');
  assert.equal(syntax.response, '{"kind":');
  assert.match(syntax.message, /строка 1/);
  const schema = reject('{"kind":"development","goal":"test","criteria":["ok",1]}');
  assert.equal(schema.field, 'criteria[1]');
  assert.equal(schema.parsing, 'ok');
  assert.match(schema.validationError, /строка до 400/);
  assert.equal(failure('generation', new Error(), { finishReason:'length' }).parsing, 'skipped');
  const http = failure('transport', new Error('HTTP 503 secret body'));
  assert.match(http.message, /503/);
  assert.doesNotMatch(JSON.stringify(http), /secret body/);
  assert.equal(http.finish_reason, null);
});

test('intent diagnostics withhold credentials even in broken or escaped responses', () => {
  const { failure } = require('../core/intent');
  for (const content of ['{"apiKey":"example"', 'Bearer example', 'Cookie: example', 'пароль example',
    '{"pass\\u0077ord":"example"}', 'https://user:example@localhost', 'text known-value']) {
    const report = failure('generation', new Error(), { content, finishReason:'untrusted' }, ['known-value']);
    assert.equal(report.redacted, true, content);
    assert.equal(report.response, null);
    assert.equal(report.finish_reason, null);
  }
});
