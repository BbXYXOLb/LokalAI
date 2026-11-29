'use strict';
// Electron main process: окно, трей, IPC к модулям core/.
// Smoke-тест: electron . --smoke-test  (сам завершается, печатает SMOKE OK / SMOKE FAIL)
const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const config = require('../core/config');
const engine = require('../core/engine');
const sup = require('../core/supervisor');
const llm = require('../core/llm');
const monitor = require('../core/monitor');
const db = require('../core/db');
const compress = require('../core/compress');
const loopguard = require('../core/loop-guard');

const SMOKE = process.argv.includes('--smoke-test');
const CHAT_SMOKE = process.argv.includes('--chat-smoke');
const UI_VERIFY = process.argv.includes('--ui-verify'); // полный прогон живого UI (нужен движок с моделью)
const UI_VERIFY_RESTORE = process.argv.includes('--ui-verify-restore'); // проверка восстановления после перезапуска
let win = null;
let tray = null;
let currentAbort = null;
let quitting = false;
let store = null; // SQLite-хранилище (core/db.js)
let currentConvId = null; // текущий диалог
let lastCompression = null; // {did, before, after, at}
let loopGuard = null; // guard агентного цикла (Phase 4: инструменты)

// Автозаголовок: первый вопрос пользователя становится названием диалога.
function autoTitleConversation(convId, userText) {
  try {
    if (!store) return;
    const conv = store.getConversation(convId);
    if (!conv || conv.title !== 'Новый диалог' || !userText) return;
    const title = String(userText).replace(/\s+/g, ' ').trim().slice(0, 40);
    if (title) store.setConversationTitle(convId, title);
  } catch (e) {
    /* ignore */
  }
}

// Суммаризатор для сжатия контекста — сама основная модель (ARCHITECTURE.md §4:
// вторая модель не используется).
function makeSummarizer() {
  return async (prompt) => {
    const r = await llm.chatComplete([{ role: 'user', content: prompt }], { maxTokens: 1024, temperature: 0 });
    return (r && r.content) || '';
  };
}

function ipcConversationsItems() {
  try {
    return store ? store.listConversations().map((c) => ({ id: c.id, title: c.title, updated: c.updated })) : [];
  } catch (e) {
    return [];
  }
}

// ---------- иконка трея: PNG 32x32 генерируем на лету (без внешних файлов) ----------
function crc32(buf) {
  if (zlib.crc32) return zlib.crc32(buf) >>> 0;
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function makeSolidPng(size, rgba) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0; // filter 0
    for (let x = 0; x < size; x++) {
      const o = rowStart + 1 + x * 4;
      raw[o] = rgba[0];
      raw[o + 1] = rgba[1];
      raw[o + 2] = rgba[2];
      raw[o + 3] = rgba[3];
    }
  }
  function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- IPC ----------
function registerIpc() {
  ipcMain.handle('app:ready', async () => {
    const cfg = config.getConfig();
    let history = [];
    try {
      if (store && currentConvId) history = store.listMessages(currentConvId);
    } catch (e) {
      history = [];
    }
    return {
      name: cfg.app.name,
      version: cfg.app.version,
      modelId: cfg.engine.modelId,
      contextSize: cfg.engine.contextSize,
      convId: currentConvId,
      history,
    };
  });

  ipcMain.handle('engine:status', async () => {
    const es = await engine.status();
    const ss = sup.readState();
    return {
      engine: es,
      desired: ss.desired || 'off',
      managed: !!ss.managed,
      restarts: ss.restarts || 0,
      lastError: ss.lastError || null,
      lastReady: ss.lastReady || null,
    };
  });

  ipcMain.handle('engine:start', async () => {
    try {
      await sup.desiredOn();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e && e.message ? e.message : e) };
    }
  });

  ipcMain.handle('engine:stop', async () => {
    try {
      await sup.desiredOff();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e && e.message ? e.message : e) };
    }
  });

  ipcMain.handle('chat:send', async (evt, payload) => {
    const controller = new AbortController();
    currentAbort = controller;
    const convId = currentConvId;
    try {
      const reqMsgs = payload.messages || [];
      // 1) Сохраняем сообщение пользователя в историю (SQLite).
      let userText = '';
      for (let i = reqMsgs.length - 1; i >= 0; i--) {
        if (reqMsgs[i] && reqMsgs[i].role === 'user') {
          userText = String(reqMsgs[i].content || '');
          break;
        }
      }
      if (store && convId) {
        store.addMessage(convId, { role: 'user', content: userText });
        autoTitleConversation(convId, userText);
      }
      // 2) Сжатие контекста до запроса (ARCHITECTURE.md §4).
      //    Ошибка сжатия не должна ломать чат — откат на полный список.
      let msgs = reqMsgs;
      let compression = { did: false, before: 0, after: 0 };
      try {
        const cfg = config.getConfig();
        const budget = (cfg.limits && cfg.limits.defaultTokenBudget) || 24000;
        const existingSummary = store && convId ? store.getConversationSummary(convId) : null;
        const prepared = await compress.prepareMessages(reqMsgs, budget, {
          keepRecent: 6,
          existingSummary: existingSummary || null,
          summarizer: makeSummarizer(),
        });
        msgs = prepared.messages;
        compression = { did: prepared.did, before: prepared.before, after: prepared.after };
        if (prepared.did && store && convId) {
          store.setConversationSummary(convId, prepared.summary || '');
        }
      } catch (e) {
        compression = { did: false, error: String((e && e.message) || e) };
      }
      lastCompression = Object.assign({ at: Date.now() }, compression);
      // 3) Стриминг ответа.
      const result = await llm.chatStream(msgs, {
        temperature: payload.temperature,
        maxTokens: payload.maxTokens,
        signal: controller.signal,
        onDelta: (delta, content) => {
          if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
            win.webContents.send('chat:delta', { delta, content });
          }
        },
        onReasoningDelta: (delta, content) => {
          if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
            win.webContents.send('chat:reasoning', { delta, content });
          }
        },
      });
      // 4) Сохраняем ответ ассистента (включая reasoning и usage).
      if (store && convId) {
        store.addMessage(convId, {
          role: 'assistant',
          content: result.content,
          reasoning: result.reasoning || null,
          usage: result.usage || null,
          meta: { kind: 'answer', timing: result.timing || null, aborted: !!result.aborted },
        });
        store.touchConversation(convId);
      }
      return {
        ok: true,
        content: result.content,
        reasoning: result.reasoning,
        usage: result.usage,
        timing: result.timing,
        convId,
        compression,
        aborted: !!result.aborted,
      };
    } catch (e) {
      if (controller.signal.aborted) return { ok: false, aborted: true, error: 'остановлено', convId };
      return { ok: false, error: String(e && e.message ? e.message : e), convId };
    } finally {
      if (currentAbort === controller) currentAbort = null;
    }
  });

  ipcMain.on('chat:abort', () => {
    if (currentAbort) currentAbort.abort();
  });

  // ---------- диалоги / память / задачи / loop-guard (SQLite) ----------
  ipcMain.handle('conversations:list', () => {
    return { current: currentConvId, items: ipcConversationsItems() };
  });
  ipcMain.handle('conversations:open', (evt, id) => {
    if (!store) return { current: currentConvId, messages: [] };
    const conv = store.getConversation(id);
    if (!conv) return { current: currentConvId, messages: [] };
    currentConvId = id;
    if (loopGuard) loopGuard.reset();
    return { current: id, messages: store.listMessages(id) };
  });
  ipcMain.handle('conversations:new', () => {
    if (!store) return { current: currentConvId, items: [] };
    currentConvId = store.createConversation();
    if (loopGuard) loopGuard.reset();
    return { current: currentConvId, items: ipcConversationsItems() };
  });
  ipcMain.handle('conversations:title', (evt, p) => {
    if (!store || !p || !p.id) return { ok: false, items: [] };
    store.setConversationTitle(p.id, p.title || 'Новый диалог');
    return { ok: true, items: ipcConversationsItems() };
  });
  ipcMain.handle('conversations:delete', (evt, id) => {
    if (!store) return { ok: false, current: currentConvId, items: [] };
    store.deleteConversation(id);
    if (currentConvId === id) {
      const rest = store.listConversations();
      currentConvId = rest.length ? rest[0].id : store.createConversation();
    }
    return { ok: true, current: currentConvId, items: ipcConversationsItems() };
  });
  ipcMain.handle('tasks:list', () => (store ? store.listTasks() : []));
  ipcMain.handle('tasks:create', (evt, p) => (store ? store.createTask(p || {}) : null));
  ipcMain.handle('tasks:update', (evt, p) => (store && p && p.id != null ? store.updateTask(p.id, p) : null));
  ipcMain.handle('tasks:delete', (evt, id) => {
    if (store) store.deleteTask(id);
    return { ok: true };
  });
  ipcMain.handle('memory:list', (evt, p) => {
    if (!store) return [];
    const query = p && p.query ? p.query : null;
    return query ? store.searchMemory(query, 10) : store.listMemory(10);
  });
  ipcMain.handle('memory:add', (evt, p) => {
    if (!store || !p || !p.text) return null;
    return store.addMemory(p.kind || 'fact', p.text, p.importance || 1);
  });
  ipcMain.handle('memory:delete', (evt, id) => {
    if (store) store.deleteMemory(id);
    return { ok: true };
  });
  // Защита от зацикливания агентного цикла (использует Phase 4: инструменты).
  ipcMain.handle('loop:check', (evt, p) => {
    if (!loopGuard) return { ok: false, reason: 'no-guard', step: 0, total: 0 };
    return loopGuard.check(p && p.action, p ? p.result : undefined);
  });
  ipcMain.handle('loop:reset', () => {
    if (loopGuard) loopGuard.reset();
    return { ok: true };
  });
  ipcMain.handle('compression:status', () => lastCompression);

  ipcMain.handle('emergency:stop', () => {
    if (currentAbort) currentAbort.abort();
    return { ok: true };
  });

  ipcMain.handle('app:quit', () => {
    quit();
    return { ok: true };
  });
  ipcMain.handle('win:minimize', () => {
    if (win) win.minimize();
    return { ok: true };
  });
  ipcMain.handle('win:close', () => {
    if (win) win.hide();
    return { ok: true };
  });
}
// ---------- окно и трей ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 860,
    minHeight: 560,
    show: false,
    backgroundColor: '#101418',
    title: 'LokalAI',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.once('ready-to-show', () => win.show());
  // «Закрыть» = скрыть в трей (если мы не выходим по-настоящему)
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      win.hide();
    }
  });
}

function createTray() {
  const icon = nativeImage.createFromBuffer(makeSolidPng(32, [76, 195, 128, 255]));
  if (icon.isEmpty()) console.error('[lokalai] иконка трея пуста');
  tray = new Tray(icon);
  tray.setToolTip('LokalAI — локальный ИИ-ассистент');
  updateTrayMenu('…');
}

let lastTrayStatus = '';
function updateTrayMenu(statusText) {
  if (!tray) return;
  if (statusText === lastTrayStatus) return;
  lastTrayStatus = statusText;
  const template = [
    { label: 'Открыть LokalAI', click: () => { if (win) { win.show(); win.focus(); } } },
    { label: 'Статус: ' + statusText, enabled: false },
    { type: 'separator' },
    { label: 'Загрузить модель', click: () => { sup.desiredOn().catch(() => {}); } },
    { label: 'Выгрузить модель', click: () => { sup.desiredOff().catch(() => {}); } },
    { type: 'separator' },
    { label: 'Экстренный стоп', click: () => { if (currentAbort) currentAbort.abort(); } },
    { type: 'separator' },
    { label: 'Выход', click: () => quit() },
  ];
  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function quit() {
  quitting = true;
  app.quit();
}

// ---------- мониторинг: пушим снапшот раз в секунду ----------
function startMonitorLoop() {
  let busy = false;
  setInterval(async () => {
    if (busy) return; // предыдущий снапшот ещё в пути (nvidia-smi может тормозить)
    busy = true;
    try {
      const snap = await monitor.snapshot();
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send('monitor:tick', snap);
      }
      const eng = snap.engine || {};
      const statusText = eng.running ? (eng.modelLoaded ? 'модель загружена' : 'сервер работает') : 'выключен';
      updateTrayMenu(statusText);
    } catch (e) {
      /* ignore */
    } finally {
      busy = false;
    }
  }, 1000);
}

// ---------- автозапуск модели (config.engine.autoStart) ----------
async function autoStartEngine() {
  const cfg = config.getConfig();
  if (!cfg.engine || !cfg.engine.autoStart) return;
  try {
    const st = await engine.status();
    if (st.running && st.modelLoaded) {
      console.log('[lokalai] движок уже работает');
      return;
    }
    console.log('[lokalai] запрашиваю запуск движка (autoStart)');
    await sup.desiredOn();
  } catch (e) {
    console.error('[lokalai] autoStart error:', e);
  }
}

// ---------- SQLite: история диалогов, память, задачи ----------
function initDb() {
  try {
    const cfg = config.getConfig();
    const file = config.resolvePath(cfg.paths && cfg.paths.sqlite);
    store = db.createStore(file);
    const convs = store.listConversations();
    currentConvId = convs.length ? convs[0].id : store.createConversation();
    loopGuard = loopguard.createLoopGuard((cfg.safety || {}));
    const pending = store.listPending();
    if (pending.length) {
      console.log('[lokalai] восстановлено незавершённых задач: ' + pending.map((t) => t.title).join(', '));
    }
    console.log('[lokalai] база: ' + file + ' (диалог #' + currentConvId + ')');
  } catch (e) {
    console.error('[lokalai] db error:', e);
    store = null;
    currentConvId = null;
  }
}

// ---------- smoke-тест ----------
function runSmoke() {
  win.webContents.once('did-finish-load', async () => {
    const fail = (msg) => {
      console.error('SMOKE FAIL:', msg);
      app.exit(1);
    };
    try {
      const title = await win.webContents.executeJavaScript('document.title');
      const apiType = await win.webContents.executeJavaScript('typeof window.api');
      const snap = await monitor.snapshot();
      const es = await engine.status();
      console.log('SMOKE title=' + title);
      console.log('SMOKE api=' + apiType);
      console.log('SMOKE gpu=' + JSON.stringify(snap.gpu));
      console.log('SMOKE engine=' + JSON.stringify(es));
      if (title !== 'LokalAI') return fail('title: ' + title);
      if (apiType !== 'object') return fail('window.api не выложен');
      if (!snap || typeof snap.ts !== 'number') return fail('monitor.snapshot');
      if (!es || typeof es.running !== 'boolean') return fail('engine.status');
      if (CHAT_SMOKE) {
        // Полный путь чата: renderer -> preload (IPC) -> llm.chatStream -> реальный сервер.
        const res = await win.webContents.executeJavaScript(
          "window.api.invoke('chat:send', { messages: [{ role: 'user', content: 'Ответь ровно одним словом: да' }], temperature: 0, maxTokens: 512 })"
        );
        console.log('SMOKE chat=' + JSON.stringify(res));
        if (!res || !res.ok) return fail('chat: ' + (res && res.error ? res.error : 'нет ответа'));
        if (!res.content || !res.content.trim()) return fail('chat: пустой ответ');
        const lastDelta = await win.webContents.executeJavaScript('window.__lastDelta || ""');
        console.log('SMOKE stream.delta.len=' + lastDelta.length);
        if (!lastDelta) return fail('streaming: chat:delta не пришли');
      }
      console.log('SMOKE OK');
      app.exit(0);
    } catch (e) {
      fail(String(e));
    }
  });
}

// Чистое закрытие БД перед app.exit (app.exit не вызывает will-quit).
function uiStoreClose() {
  try {
    if (store) store.close();
  } catch (e) {
    /* ignore */
  }
}

// ---------- headless UI-проверка: electron . --ui-verify ----------
// Полный прогон живого UI (настоящее окно, настоящий IPC, настоящая модель):
// создание диалога, задачи (в т.ч. восстановленные), память, чат со
// стримингом, «Стоп» посреди стрима, переключение и удаление диалогов,
// отсутствие ошибок консоли renderer. В конце пишет
// data/ui-verify-restore.json для второй команды --ui-verify-restore.
function runUiVerify() {
  const UV_CHAT = 'Проверка: ответь одним словом: да';
  const UV_LONG = 'Напиши очень длинное подробное эссе о котах, не меньше 500 слов';
  const UV_MEM = 'UI-проверка: факт для памяти';
  const UV_TASK = 'UI-проверка: задача';
  const RESTORE_FILE = path.join(config.ROOT, 'data', 'ui-verify-restore.json');

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const uvJs = (expr) => win.webContents.executeJavaScript(expr);
  async function uvWait(condExpr, ms) {
    const t0 = Date.now();
    let lastErr = null;
    while (Date.now() - t0 < ms) {
      try {
        if (await uvJs(condExpr)) return true;
      } catch (e) {
        lastErr = e; // страница в процессе — ждём дальше
      }
      await sleep(300);
    }
    if (lastErr) console.log('debug uvWait: ' + String(lastErr && lastErr.message ? lastErr.message : lastErr));
    return false;
  }
  let checks = 0;
  function uvOk(cond, msg) {
    checks++;
    console.log((cond ? 'ok   - ' : 'FAIL - ') + msg);
    if (!cond) throw new Error('check failed: ' + msg);
  }
  const consoleErrors = [];
  win.webContents.on('console-message', (event, level, message) => {
    let m, lv;
    if (typeof level === 'number') {
      lv = level;
      m = String(message || '');
    } else if (event && typeof event.message === 'string') {
      lv = event.level != null ? event.level : 1;
      m = event.message;
    } else {
      return;
    }
    if (m.indexOf('favicon') < 0) console.log('[renderer] ' + m);
    if (lv >= 3 && m.indexOf('favicon') < 0) consoleErrors.push(m);
  });

  // Чистое завершение: закрываем окно и БД (app.exit не вызывает will-quit),
  // чтобы не было «Object has been destroyed» после прогона.
  const uvFinish = (code) => {
    try {
      if (win && !win.isDestroyed()) win.close();
    } catch (e) {
      /* ignore */
    }
    uiStoreClose();
    app.exit(code);
  };
  win.webContents.once('did-fail-load', (e, errorCode, errorDescription) => {
    if (e && e.isMainFrame === false) return; // подресурс, не главное окно
    console.error('UI-VERIFY FAIL: did-fail-load ' + errorCode + ' ' + String(errorDescription));
    uvFinish(1);
  });

  win.webContents.once('did-finish-load', async () => {
    try {
      const deadline = Date.now() + 240000;
      const guard = () => {
        if (Date.now() > deadline) throw new Error('общий таймаут (240 с)');
      };
      const expTitle = UV_CHAT.replace(/\s+/g, ' ').trim().slice(0, 40);

      // 0) Очистка тестовых остатков ранее прерванных прогонов.
      store.listMemory(500).filter((m) => m.text === UV_MEM).forEach((m) => store.deleteMemory(m.id));
      store.listTasks().filter((t) => t.title === UV_TASK).forEach((t) => store.deleteTask(t.id));
      store.listConversations().filter((c) => c.title === expTitle).forEach((c) => store.deleteConversation(c.id));

      // 1) app:ready: sidebar с диалогами отрисован.
      guard();
      uvOk(await uvWait("document.querySelectorAll('#conv-list .item').length > 0", 15000), 'sidebar: список диалогов отрисован');

      // 2) Новый диалог (кнопка в UI).
      const convsBefore = store.listConversations().length;
      await uvJs("document.querySelector('#btn-conv-new').click()");
      await sleep(500);
      const testConv = store.listConversations()[0];
      uvOk(!!testConv && store.listConversations().length === convsBefore + 1, 'диалог: создан кнопкой');
      uvOk(
        await uvWait("var m = document.querySelector('#messages .msg'); !!m && m.textContent.indexOf('Новый диалог') >= 0", 5000),
        'диалог: окно сброшено (приветствие)'
      );

      // 3) Задачи: in_progress → done → удалить (список + бейджи).
      const tid = store.createTask({ title: UV_TASK, status: 'in_progress' });
      await uvJs('window.refreshTasks()');
      uvOk(await uvWait("var b = document.querySelector('#tasks-list .item.st-in_progress .badge'); !!b && b.textContent === 'выполняется'", 5000), 'задачи: бейдж «выполняется»');
      store.updateTask(tid, { status: 'done' });
      await uvJs('window.refreshTasks()');
      uvOk(await uvWait("var b = document.querySelector('#tasks-list .item.st-done .badge'); !!b && b.textContent === 'готово'", 5000), 'задачи: бейдж «готово»');
      store.deleteTask(tid);
      await uvJs('window.refreshTasks()');
      uvOk(await uvWait("!document.querySelector('#tasks-list .item')", 5000), 'задачи: удалена из списка');

      // 4) Память: добавление через UI → сохранение в SQLite → удаление.
      await uvJs("document.querySelector('#mem-input').value = " + JSON.stringify(UV_MEM) + ";");
      await uvJs('window.addMemory()');
      const memFound = await uvWait(
        "Array.from(document.querySelectorAll('#memory-list .item .txt')).some((el) => el.textContent === " + JSON.stringify(UV_MEM) + ')',
        5000
      );
      if (!memFound) {
        try {
          console.log('debug #memory-list:', await uvJs("document.querySelector('#memory-list').innerHTML"));
        } catch (e) {
          /* ignore */
        }
      }
      uvOk(memFound, 'память: отрисована в списке');
      const memRows = store.listMemory(500).filter((m) => m.text === UV_MEM);
      uvOk(memRows.length > 0, 'память: сохранена в SQLite');
      memRows.forEach((m) => store.deleteMemory(m.id));
      await uvJs('window.refreshMemory()');
      uvOk(await uvWait("Array.from(document.querySelectorAll('#memory-list .item .txt')).every((el) => el.textContent !== " + JSON.stringify(UV_MEM) + ')', 5000), 'память: удалена из списка');

      // 5) Чат: полный цикл с реальным стримингом.
      guard();
      const aBefore = await uvJs("document.querySelectorAll('#messages .msg.assistant').length");
      await uvJs("document.querySelector('#input').value = " + JSON.stringify(UV_CHAT) + ";");
      await win.webContents.executeJavaScript('window.send()'); // резолвится по завершении хода
      uvOk((await uvJs('window.__lastDelta || ""')) !== '', 'чат: стриминг шёл (chat:delta пришли)');
      uvOk((await uvJs("document.querySelectorAll('#messages .msg.user').length")) === 1, 'чат: сообщение пользователя в окне');
      uvOk((await uvJs("document.querySelectorAll('#messages .msg.assistant').length")) === aBefore + 1, 'чат: ровно один новый ответ ассистента');
      const a1 = await uvJs("Array.from(document.querySelectorAll('#messages .msg.assistant')).pop().textContent");
      uvOk(typeof a1 === 'string' && a1.trim().length > 0, 'чат: ответ не пустой');
      const meta1 = await uvJs("document.querySelector('#chat-meta').textContent");
      uvOk(meta1 !== 'Генерация…' && meta1 !== 'Думает…', 'чат: статус не застрял после ответа');
      uvOk(store.getConversation(testConv.id).title === expTitle, 'чат: автозаголовок диалога вычислен');
      uvOk(
        (await uvJs("Array.from(document.querySelectorAll('#conv-list .item .txt')).some((el) => el.textContent === " + JSON.stringify(expTitle) + ')')) === true,
        'чат: заголовок виден в sidebar'
      );
      const db1 = store.listMessages(testConv.id);
      uvOk(db1.length === 2 && db1[0].role === 'user' && db1[0].content === UV_CHAT && db1[1].role === 'assistant' && db1[1].content.length > 0, 'чат: история сохранена в SQLite (2 сообщения)');
      const comp1 = await uvJs("window.api.invoke('compression:status')");
      uvOk(!!comp1 && typeof comp1.did === 'boolean' && comp1.did === false, 'сжатие: статус доступен по IPC (пока не сжималось)');

      // 6) «Стоп»: длинный ответ, отмена посреди стрима.
      guard();
      await uvJs('window.__lastDelta = "";');
      await uvJs("document.querySelector('#input').value = " + JSON.stringify(UV_LONG) + ";");
      const sendP = win.webContents.executeJavaScript('window.send()');
      uvOk(await uvWait("document.querySelector('#btn-abort').disabled === false", 90000), 'стоп: ход активен (кнопка «Стоп» доступна)');
      uvOk(await uvWait("window.__lastDelta && window.__lastDelta.length > 0", 60000), 'стоп: стриминг идёт');
      await uvJs("document.querySelector('#btn-abort').click()");
      try {
        await sendP;
      } catch (e) {
        uvOk(false, 'стоп: send() упал: ' + String(e));
      }
      uvOk(await uvWait("document.querySelector('#chat-meta').textContent === 'Остановлено'", 5000), 'стоп: статус «Остановлено»');
      uvOk((await uvJs("document.querySelectorAll('#messages .msg.assistant').length")) === aBefore + 2, 'стоп: дублей ответа нет (ровно +1 к предыдущему)');
      uvOk((await uvJs("document.querySelector('#btn-send').disabled === false")) === true, 'стоп: кнопка отправки снова активна');

      // 7) Переключение диалогов и возврат.
      const others = store.listConversations().filter((c) => c.id !== testConv.id);
      if (others.length) {
        const otherId = others[others.length - 1].id;
        await uvJs('window.openConversation(' + otherId + ')');
        const nOther = await uvJs("document.querySelectorAll('#messages .msg').length");
        uvOk(nOther === store.listMessages(otherId).length, 'переключение: история другого диалога отрисована (' + nOther + ')');
        await uvJs('window.openConversation(' + testConv.id + ')');
        uvOk((await uvJs("document.querySelectorAll('#messages .msg.user').length")) === 2, 'переключение: возврат в текущий диалог (2 вопроса)');
      }

      // 8) Удаление диалогов.
      // 8a) неактивный — кнопкой ✕ в sidebar.
      const tmpId = store.createConversation();
      await uvJs('window.openConversation(' + testConv.id + ')');
      await uvJs('window.refreshConversations()');
      const firstTxt = await uvJs("document.querySelector('#conv-list .item .txt').textContent");
      const nConvs = store.listConversations().length;
      uvOk(!!store.getConversation(tmpId) && firstTxt === 'Новый диалог', 'удаление: новый диалог — первый в списке');
      await uvJs("document.querySelector('#conv-list .item .del').click()");
      uvOk((await uvWait("document.querySelectorAll('#conv-list .item').length === " + (nConvs - 1), 5000)) && store.getConversation(tmpId) === null, 'удаление: диалог удалён из списка');
      uvOk(store.getConversation(testConv.id) !== null, 'удаление: текущий диалог не затронут');
      // 8b) активный — через IPC (current переключается на следующий).
      const tmp2 = store.createConversation();
      currentConvId = tmp2; // имитируем «текущий»
      const rDel = await uvJs('window.api.invoke("conversations:delete", ' + tmp2 + ')');
      uvOk(!!rDel && rDel.ok && currentConvId === testConv.id && store.getConversation(tmp2) === null, 'удаление: при удалении текущего current переключается на следующий');
      await uvJs('window.api.invoke("conversations:open", ' + testConv.id + ')');

      // 9) Инфо для проверки восстановления (вторая команда).
      const info = { convId: testConv.id, title: expTitle, chatText: UV_CHAT, longText: UV_LONG };
      fs.writeFileSync(RESTORE_FILE, JSON.stringify(info, null, 2));

      // 10) Ошибок консоли renderer нет.
      uvOk(consoleErrors.length === 0, 'консоль: ошибок renderer нет' + (consoleErrors.length ? ' — ' + consoleErrors.join(' | ') : ''));

      console.log('UI-VERIFY OK (' + checks + ' checks)');
      uvFinish(0);
    } catch (e) {
      console.error('UI-VERIFY FAIL:', e && e.stack ? e.stack : e);
      uvFinish(1);
    }
  });
}

// ---------- проверка после перезапуска: electron . --ui-verify-restore ----------
// Читает data/ui-verify-restore.json (записывает --ui-verify) и проверяет,
// что диалог и все сообщения (включая обрванный ответ) восстановлены из SQLite.
function runUiVerifyRestore() {
  const infoFile = path.join(config.ROOT, 'data', 'ui-verify-restore.json');
  let failed = null;
  const ok = (cond, msg) => {
    if (cond) console.log('ok   - ' + msg);
    else if (!failed) {
      failed = msg;
      console.error('FAIL - ' + msg);
    }
  };
  try {
    const info = JSON.parse(fs.readFileSync(infoFile, 'utf8'));
    const conv = store.getConversation(info.convId);
    ok(!!conv, 'перезапуск: диалог восстановлен');
    if (conv) ok(conv.title === info.title, 'перезапуск: заголовок сохранён');
    const msgs = store.listMessages(info.convId);
    ok(msgs.length >= 4, 'перезапуск: восстановлены все сообщения (' + msgs.length + ')');
    const users = msgs.filter((m) => m.role === 'user');
    ok(users.some((m) => m.content === info.chatText), 'перезапуск: первый вопрос восстановлен');
    ok(users.some((m) => m.content === info.longText), 'перезапуск: второй (прерванный) вопрос восстановлен');
    const answers = msgs.filter((m) => m.role === 'assistant');
    ok(answers.length >= 2 && !!answers[0] && !!answers[0].content && answers[0].content.length > 0, 'перезапуск: ответы восстановлены');
    ok(answers.some((m) => m.meta && m.meta.aborted === true), 'перезапуск: обрванный ответ помечен aborted');
    ok(!!currentConvId, 'перезапуск: текущий диалог задан');
    if (!failed) {
      store.deleteConversation(info.convId); // убираем тестовый диалог
      try {
        fs.unlinkSync(infoFile);
      } catch (e) {
        /* ignore */
      }
      console.log('UI-RESTORE OK');
      uiStoreClose();
      app.exit(0);
    } else {
      console.error('UI-RESTORE FAIL');
      uiStoreClose();
      app.exit(1);
    }
  } catch (e) {
    console.error('UI-RESTORE FAIL:', e && e.stack ? e.stack : e);
    uiStoreClose();
    app.exit(1);
  }
}

// ---------- запуск ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      win.show();
      win.focus();
    }
  });
  app.whenReady().then(() => {
    registerIpc();
    initDb();
    if (UI_VERIFY_RESTORE) {
      runUiVerifyRestore(); // сам завершает процесс (app.exit)
      return;
    }
    createWindow();
    createTray();
    startMonitorLoop();
    if (UI_VERIFY) {
      runUiVerify();
    } else if (SMOKE) {
      runSmoke();
    } else {
      autoStartEngine();
    }
  });
}

app.on('will-quit', () => {
  if (store) {
    try {
      store.close();
    } catch (e) {
      /* ignore */
    }
  }
});


