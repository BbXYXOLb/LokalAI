'use strict';
// Electron main process: окно, трей, IPC к модулям core/.
// Smoke-тест: electron . --smoke-test  (сам завершается, печатает SMOKE OK / SMOKE FAIL)
const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain } = require('electron');
const path = require('path');
const zlib = require('zlib');
const config = require('../core/config');
const engine = require('../core/engine');
const sup = require('../core/supervisor');
const llm = require('../core/llm');
const monitor = require('../core/monitor');

const SMOKE = process.argv.includes('--smoke-test');
const CHAT_SMOKE = process.argv.includes('--chat-smoke');
let win = null;
let tray = null;
let currentAbort = null;
let quitting = false;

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
    return {
      name: cfg.app.name,
      version: cfg.app.version,
      modelId: cfg.engine.modelId,
      contextSize: cfg.engine.contextSize,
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
    try {
      const result = await llm.chatStream(payload.messages || [], {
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
      return { ok: true, content: result.content, reasoning: result.reasoning, usage: result.usage, timing: result.timing };
    } catch (e) {
      if (controller.signal.aborted) return { ok: false, aborted: true, error: 'остановлено' };
      return { ok: false, error: String(e && e.message ? e.message : e) };
    } finally {
      if (currentAbort === controller) currentAbort = null;
    }
  });

  ipcMain.on('chat:abort', () => {
    if (currentAbort) currentAbort.abort();
  });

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
    createWindow();
    createTray();
    startMonitorLoop();
    if (SMOKE) {
      runSmoke();
    } else {
      autoStartEngine();
    }
  });
}


