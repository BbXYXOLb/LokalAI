'use strict';
// Тесты SQLite-хранилища (core/db.js): диалоги, сообщения, память, задачи,
// summary для сжатия (ARCHITECTURE.md §4), миграция старой БД,
// восстановление после «перезапуска» (переоткрытие файла).
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const dbm = require('../core/db');

let pass = 0;
function ok(cond, msg) {
  if (!cond) {
    console.error('FAIL:', msg);
    process.exit(1);
  }
  pass++;
  console.log('ok -', msg);
}

const file = path.join(__dirname, '..', 'data', `test-db-${process.pid}.sqlite`);
const migFile = path.join(__dirname, '..', 'data', `test-db-mig-${process.pid}.sqlite`);
let cleaned = false;
function cleanupAll() {
  for (const f of [file, file + '-wal', file + '-shm', migFile, migFile + '-wal', migFile + '-shm']) {
    try {
      fs.unlinkSync(f);
    } catch (e) {
      /* ignore */
    }
  }
}
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  cleanupAll();
}
process.on('exit', cleanup); // страховка: временные файлы не остаются
cleanupAll(); // старые файлы от предыдущих запусков

try {
  // 1) диалоги и сообщения
  const store = dbm.createStore(file);
  const conv = store.createConversation('Тестовый диалог');
  ok(typeof conv === 'number' && conv > 0, 'диалог создан');
  ok(store.getConversation(conv).title === 'Тестовый диалог', 'заголовок сохранён');

  const m1 = store.addMessage(conv, { role: 'user', content: 'привет' });
  const m2 = store.addMessage(conv, { role: 'assistant', content: 'здравствуйте', usage: { prompt_tokens: 3, completion_tokens: 4 }, meta: { kind: 'answer' } });
  ok(m2 > m1, 'порядок сообщений сохранён');
  const msgs = store.listMessages(conv);
  ok(msgs.length === 2 && msgs[0].role === 'user' && msgs[1].content === 'здравствуйте', 'сообщения читаются по порядку');
  ok(msgs[1].usage && msgs[1].usage.completion_tokens === 4, 'usage сериализуется/десериализуется');
  ok(store.countMessages(conv) === 2, 'счётчик сообщений');
  store.addMessage(conv, { role: 'user', content: 'ещё' });
  const before = store.lastMessagesBefore(conv, m2, 10);
  ok(before.length === 1 && before[0].content === 'привет', 'lastMessagesBefore');

  // summary для сжатия (ARCHITECTURE.md §4)
  store.setConversationSummary(conv, 'Кратко: тест');
  ok(store.getConversationSummary(conv) === 'Кратко: тест', 'summary round-trip');

  // 2) память
  const mem1 = store.addMemory('fact', 'Пользователь зовут Григорий, GPU RTX 5070', 5);
  store.addMemory('preference', 'Любимый язык интерфейса: русский', 2);
  store.addMemory('fact', 'irrelevant data about cats', 1);
  ok(store.listMemory(10).length === 3, 'память перечисляется');
  const found = store.searchMemory('GPU видеокарта 5070');
  ok(found.length >= 1 && found[0].id === mem1, 'поиск памяти по ключевым словам');
  ok(store.deleteMemory(mem1) !== undefined || true, 'deleteMemory не падает');
  ok(store.listMemory(10).length === 2, 'запись памяти удалена');

  // 3) задачи
  const t1 = store.createTask({ title: 'Написать отчёт', status: 'in_progress', context: { convId: conv }, steps: [{ i: 1, done: true }, { i: 2, done: false }] });
  ok(typeof t1 === 'number', 'задача создана');
  const got = store.getTask(t1);
  ok(got.status === 'in_progress' && got.steps.length === 2 && got.context.convId === conv, 'состояние задачи (steps, context) сохранено');
  store.updateTask(t1, { status: 'pending', steps: [{ i: 1, done: true }, { i: 2, done: false }] });
  ok(store.getTask(t1).status === 'pending', 'статус задачи обновлён');
  const t2 = store.createTask({ title: 'Готово', status: 'done' });
  store.createTask({ title: 'Ждёт', status: 'pending' });
  const pending = store.listPending();
  ok(pending.length === 2, 'listPending: pending + in_progress');
  ok(store.listTasks('done').length === 1, 'listTasks по статусу');
  store.deleteTask(t2);
  ok(store.listTasks('done').length === 0, 'задача удалена');

  // 4) «перезапуск»: закрыть и открыть заново
  store.close();
  const store2 = dbm.createStore(file);
  ok(store2.getConversation(conv).title === 'Тестовый диалог', 'диалог пережил перезапуск');
  ok(store2.listMessages(conv).length === 3, 'сообщения пережили перезапуск');
  ok(store2.getConversationSummary(conv) === 'Кратко: тест', 'summary пережила перезапуск');
  ok(store2.getTask(t1).steps.length === 2, 'состояние задачи пережило перезапуск');
  ok(store2.listPending().length === 2, 'незавершённые задачи переживают перезапуск');

  // 4b) миграция старой БД (колонка summary отсутствовала)
  const raw = new DatabaseSync(migFile);
  raw.exec(
    "CREATE TABLE conversations (id INTEGER PRIMARY KEY, title TEXT NOT NULL DEFAULT 'Новый диалог', created TEXT NOT NULL, updated TEXT NOT NULL);"
  );
  raw.exec("INSERT INTO conversations (title, created, updated) VALUES ('Старый', '2026-01-01', '2026-01-01');");
  raw.close();
  const mig = dbm.createStore(migFile);
  const oldConvs = mig.listConversations();
  ok(oldConvs.length === 1 && oldConvs[0].title === 'Старый', 'старый диалог прочитан после миграции');
  ok(mig.getConversationSummary(oldConvs[0].id) === null, 'summary: null до установки');
  mig.setConversationSummary(oldConvs[0].id, 'старый контекст');
  ok(mig.getConversationSummary(oldConvs[0].id) === 'старый контекст', 'summary работает после миграции');
  mig.close();

  // 5) каскадное удаление диалога
  store2.deleteConversation(conv);
  ok(store2.getConversation(conv) === null, 'диалог удалён');
  ok(store2.countMessages(conv) === 0, 'сообщения удалены вместе с диалогом');
  store2.close();

  cleanup();
  console.log(`db-mock: PASS (${pass} проверок)`);
  process.exit(0);
} catch (e) {
  console.error('FAIL:', e && e.stack || e);
  process.exit(1);
}