'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs');

const schemaVersion = 1;

function writeAtomic(file, text, io = fs) {
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    io.writeFileSync(temp, text, { flag: 'wx', mode: 0o600 });
    io.renameSync(temp, file);
  } finally {
    if (io.existsSync(temp)) io.unlinkSync(temp);
  }
}

function migrate(file, io = fs) {
  const raw = io.readFileSync(file, 'utf8');
  const current = JSON.parse(raw.replace(/^\uFEFF/, ''));
  if ((current.settingsSchemaVersion || 0) >= schemaVersion) return false;
  const backup = file + '.before-settings-v1';
  if (!io.existsSync(backup)) writeAtomic(backup, raw, io);
  writeAtomic(file, JSON.stringify({ ...current, settingsSchemaVersion: schemaVersion }, null, 2) + '\n', io);
  return true;
}

const windowDefaults = Object.freeze({ close: 'tray', autoStart: false, theme: 'dark' });

function windowSettings(input = {}) {
  const close = input?.close ?? windowDefaults.close;
  const theme = input?.theme ?? windowDefaults.theme;
  const autoStart = input?.autoStart ?? windowDefaults.autoStart;
  if (!['tray', 'exit'].includes(close) || !['dark', 'light', 'system'].includes(theme) || typeof autoStart !== 'boolean') {
    throw new Error('Проверьте настройки окна');
  }
  return { close, theme, autoStart };
}

module.exports = { writeAtomic, migrate, windowDefaults, windowSettings };
