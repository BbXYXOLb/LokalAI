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
