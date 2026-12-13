'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const config = require('../core/config');
const voice = require('../core/voice');

let capturing = false;
let installing = false;
let speechProcess;
let window;
let processState = 'stopped';
let request = null;
let shortcutApi;
let windowHidden = false;
const accelerator = 'CommandOrControl+Shift+Space';
let shortcutAvailable = false;

function stopCapture() {
  capturing = false;
  request?.abort();
  if (window && !window.isDestroyed()) window.webContents.backgroundThrottling = true;
}

function stopEngine() {
  speechProcess?.kill();
}

function close() {
  stopCapture();
  stopEngine();
}

function shortcut(api, publish) {
  shortcutApi = api;
  if (config.getConfig().voice !== undefined) registerShortcut(publish);
}

function registerShortcut(publish) {
  if (!shortcutApi || shortcutAvailable) return;
  try { shortcutAvailable = shortcutApi.register(accelerator, () => publish('voice:command', 'manual')); }
  catch { shortcutAvailable = false; }
}

function silence() {
  const pcm = 32000;
  const wav = Buffer.alloc(44 + pcm);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + pcm, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(pcm, 40);
  return wav;
}

async function waitForWhisper(child, preferences) {
  const { portOpen } = require('../core/engine');
  const { setTimeout: delay } = require('node:timers/promises');
  const deadline = Date.now() + 40000;
  while (speechProcess === child && processState === 'starting' && Date.now() < deadline) {
    if (await portOpen('127.0.0.1', preferences.port)) {
      try {
        await voice.transcribe(silence(), preferences, { signal: AbortSignal.timeout(6000) });
        if (speechProcess === child && processState === 'starting') return true;
      } catch { /* The process can open the port before its model is ready. */ }
    }
    await delay(350);
  }
  return false;
}

function register(handle, fromMainFrame, getWindow, publish) {
  handle('voice:settings', (event, input) => {
    if (!fromMainFrame(event)) return { ok: false };
    const cfg = config.getConfig();
    if (input) {
      const previous = cfg.voice;
      cfg.voice = voice.settings(input);
      try { config.saveConfig(); } catch (error) { cfg.voice = previous; throw error; }
      registerShortcut(publish);
      if (windowHidden && !cfg.voice.background) stopCapture();
    }
    return { ok: true, settings: voice.settings(cfg.voice), shortcutAvailable };
  });
  handle('voice:capture', (event, enabled) => {
    if (!fromMainFrame(event) || typeof enabled !== 'boolean') return { ok: false };
    if (!enabled) stopCapture();
    else if (!windowHidden || voice.settings(config.getConfig().voice).background) {
      capturing = true;
      window.webContents.backgroundThrottling = false;
    }
    return { ok: !enabled || capturing };
  });
  handle('voice:engine', async (event, action) => {
    if (!fromMainFrame(event)) return { ok: false };
    const cfg = config.getConfig();
    if (installing) return { ok: false, error: 'Дождитесь окончания установки Whisper' };
    if (action === 'install') {
      if (speechProcess) return { ok: false, error: 'Сначала остановите голосовой движок' };
      installing = true;
      try {
        await require('./voice-setup').installVoice(config.resolvePath('data/voice'), (engine) => {
          const latest = config.getConfig();
          const previous = latest.voiceEngine;
          latest.voiceEngine = engine;
          try { config.saveConfig(); } catch (error) { latest.voiceEngine = previous; throw error; }
        });
        return { ok: true, configured: true, state: 'stopped' };
      } catch (error) {
        return { ok: false, error: error.code ? 'Не удалось установить Whisper. Проверьте сеть и доступ к каталогу данных.' : error.message };
      } finally { installing = false; }
    }
    if (action === 'configure') {
      if (speechProcess) return { ok: false, error: 'Сначала остановите голосовой движок' };
      const mainWindow = getWindow();
      const electron = require('electron');
      const executable = await electron.dialog.showOpenDialog(mainWindow, {
        title: 'Выберите установленный whisper-server из доверенного источника', properties: ['openFile'],
      });
      if (executable.canceled) return { ok: false, cancelled: true };
      const model = await electron.dialog.showOpenDialog(mainWindow, {
        title: 'Выберите многоязычную модель Whisper', properties: ['openFile'],
        filters: [{ name: 'Модель Whisper', extensions: ['bin'] }],
      });
      if (model.canceled) return { ok: false, cancelled: true };
      const bin = fs.realpathSync(executable.filePaths[0]);
      const weights = fs.realpathSync(model.filePaths[0]);
      if (!/^whisper-server(?:\.exe)?$/i.test(path.basename(bin)) || !/\.bin$/i.test(weights) ||
          !fs.statSync(bin).isFile() || !fs.statSync(weights).isFile()) return { ok: false, error: 'Выберите whisper-server и файл модели .bin' };
      const previous = cfg.voiceEngine;
      cfg.voiceEngine = { bin, weights };
      try { config.saveConfig(); } catch (error) { cfg.voiceEngine = previous; throw error; }
    }
    if (action === 'start') {
      if (!speechProcess) {
        if (!cfg.voiceEngine) return { ok: false, error: 'Сначала выберите whisper-server и модель' };
        const { bin, weights } = cfg.voiceEngine;
        if (cfg.voiceEngine.runtime === 'msvc-x64') {
          const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
          const missing = ['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'vcomp140.dll'].filter((dll) =>
            ![system, path.dirname(bin)].some((directory) => fs.existsSync(path.join(directory, dll))));
          if (missing.length) return { ok: false, error: 'Установите Microsoft Visual C++ Redistributable x64 для Whisper. Не найдены DLL: ' + missing.join(', ') };
        }
        const preferences = voice.settings(cfg.voice);
        if (await require('../core/engine').portOpen('127.0.0.1', preferences.port)) {
          return { ok: false, error: 'Порт Whisper уже занят. Выберите другой порт в голосовых настройках.' };
        }
        if (speechProcess) return { ok: true, configured: true, state: processState };
        const child = spawn(bin, ['--model', weights, '--host', '127.0.0.1', '--port', String(preferences.port),
          '--threads', '4', '--no-gpu'], { cwd: path.dirname(bin), stdio: 'ignore', windowsHide: true });
        speechProcess = child;
        processState = 'starting';
        child.once('error', () => { if (speechProcess === child) { speechProcess = null; processState = 'error'; } });
        child.once('close', (code) => {
          if (speechProcess !== child) return;
          speechProcess = null;
          processState = code === 0 || processState === 'stopping' ? 'stopped' : 'error';
        });
        if (!await waitForWhisper(child, preferences)) {
          if (speechProcess === child && processState === 'starting') stopEngine();
          return { ok: false, error: 'Whisper не подтвердил распознавание. Проверьте DLL, речевую модель и порт.' };
        }
        processState = 'running';
      }
    }
    if (action === 'stop' && speechProcess) {
      processState = 'stopping';
      stopCapture();
      stopEngine();
      publish('voice:command', 'stop');
    }
    return { ok: true, configured: !!cfg.voiceEngine, state: processState };
  });
  handle('voice:transcribe', async (event, bytes) => {
    if (!fromMainFrame(event) || !capturing || request || !(bytes instanceof Uint8Array) || bytes.byteLength > voice.maxAudioBytes) return { ok: false };
    const controller = new AbortController();
    request = controller;
    try {
      return { ok: true, text: await voice.transcribe(bytes, voice.settings(config.getConfig().voice), { signal: controller.signal }) };
    } catch {
      return { ok: false, error: controller.signal.aborted ? 'Распознавание остановлено' :
        'Проверьте локальный whisper-server, речевую модель и порт' };
    } finally { request = null; }
  });
}

function attachWindow(win, publish) {
  windowHidden = false;
  window = win;
  const session = win.webContents.session;
  session.setPermissionRequestHandler((contents, permission, respond, details) => {
    const ownWindow = contents === win.webContents && details.isMainFrame;
    respond(ownWindow && (permission === 'clipboard-sanitized-write' || (permission === 'media' && capturing &&
      details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio')));
  });
  const visibility = (hidden) => {
    windowHidden = hidden;
    if (hidden && !voice.settings(config.getConfig().voice).background) {
      stopCapture();
      publish('voice:command', 'stop');
    }
  };
  for (const event of ['hide', 'minimize']) win.on(event, () => visibility(true));
  for (const event of ['show', 'restore']) win.on(event, () => visibility(false));
  win.webContents.on('render-process-gone', close);
  win.on('closed', () => { window = null; close(); });
}

module.exports = { register, attachWindow, shortcut, close, isActive: () => capturing };
