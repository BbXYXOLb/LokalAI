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

function catalog() {
  const generation = require('./generation');
  const groups = [
    ['general', 'window', {
      close: ['Действие при закрытии окна', ['tray', 'exit']],
      theme: ['Тема оформления', ['dark', 'light', 'system']],
      autoStart: ['Автозапуск Windows', [true, false]],
    }, windowDefaults, ['global']],
    ['autonomy', 'intent', {
      mode: ['Интерпретация намерения, уточнение задачи и согласование задания', require('./intent').modes],
    }, { mode: 'auto' }, ['global', 'project']],
  ];
  const entries = groups.flatMap(([category, prefix, fields, defaults, scopes]) =>
    Object.entries(fields).map(([field, [title, allowed]]) => ({
      key: prefix + '.' + field, category, type: typeof defaults[field], title, description: title,
      allowed, default: defaults[field], scopes, storage: 'config.json', restart: false, access: 'user', sensitive: false,
    })));
  const descriptions = {
    name: 'Имя ассистента', aliases: 'Псевдонимы и варианты произношения', language: 'Язык распознавания',
    port: 'Порт whisper-server', wake: 'Активация по имени', background: 'Фоновое прослушивание',
    sensitivity: 'Чувствительность VAD', pauseMs: 'Пауза окончания речи', speak: 'Озвучивание TTS',
    voice: 'Системный голос', rate: 'Скорость речи', volume: 'Громкость', microphone: 'Устройство микрофона',
    notifications: 'Категории голосовых уведомлений', quietFrom: 'Начало тихих часов', quietTo: 'Конец тихих часов',
  };
  for (const [field, value] of Object.entries(require('./voice').defaults)) {
    entries.push({ key: 'voice.' + field, category: 'voice', type: Array.isArray(value) ? 'array' : typeof value,
      title: descriptions[field], description: descriptions[field], default: value, scopes: ['global'], storage: 'config.json',
      restart: false, access: 'user', sensitive: field === 'microphone' });
  }
  entries.push({key:'generation.level',category:'generation',type:'string',title:'Уровень мышления',
    default:'standard',scopes:['global'],storage:'existing generation config',restart:false,
    allowed:Object.keys(generation.levels),description:'Глубина анализа и проверки. Выбирается в чате.'});
  for (const [field, definition] of Object.entries(generation.fields)) {
    const value = generation.defaults[field];
    entries.push({ key: 'generation.' + field, category: 'generation', type: typeof value, title: field,
      description: definition.at(-1), allowed: definition.length === 4 ? definition.slice(0, 2) : [true, false],
      default: value, scopes: ['global'], storage: 'existing generation config', restart: false,
      access: 'user', sensitive: false });
  }
  return entries;
}

module.exports = { writeAtomic, migrate, windowDefaults, windowSettings, catalog };
