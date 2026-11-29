'use strict';
// Локальный журнал ошибок: data/errors.log — полные stack trace БЕЗ секретов.
//
// Единая точка записи ошибок (core, main, telegram):
//   const errorlog = require('./error-log');
//   errorlog.logError('agent', err, { step: 3, convId: 7 });
//
// Запись: ISO-время, тег, `ИмяОшибки: сообщение`, контекст (JSON),
// полный stack. Перед записью вычищаются известные секреты:
//   - Telegram-токен бота `<цифры>:<35+ символов>`;
//   - `Authorization: Bearer ...` (любой Bearer-токен);
//   - ключи api_key/token/secret/password/authorization в форме
//     `key: value` / `key=value` / `"key": "value"`.
//
// Файл: <root>/data/errors.log (для тестов — переопределяется
// переменной окружения LOKALAI_ERRORS_FILE). Журнал никогда не
// бросает исключений наружу (сбой записи — console.error).

const fs = require('fs');
const path = require('path');
const config = require('./config');

const MAX_ENTRY = 64 * 1024; // один журнал-вход — не больше 64 Кб

function errorsFile() {
  if (process.env.LOKALAI_ERRORS_FILE) return process.env.LOKALAI_ERRORS_FILE;
  try {
    return path.join(config.ROOT, 'data', 'errors.log');
  } catch (e) {
    return path.join(__dirname, '..', 'data', 'errors.log');
  }
}

// Замазывает известные секреты в строке (вызывается на всей записи).
function scrub(s) {
  if (s == null) return '';
  return String(s)
    .replace(/[0-9]{8,12}:[A-Za-z0-9_-]{35,}/g, '[bot-token]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/\b(?:api_?key|token|bot_?token|secret|password|authorization)\b(\s*[:=]\s*"?)[^"\s,};)]{4,}/gi, '$1***');
}

function formatEntry(tag, err, ctx) {
  const e = err instanceof Error ? err : new Error(String(err));
  const lines = ['== ' + new Date().toISOString() + ' [' + String(tag || 'app') + '] ' + (e.name || 'Error') + ': ' + (e.message || String(err))];
  if (ctx != null) {
    let s;
    try {
      s = typeof ctx === 'string' ? ctx : JSON.stringify(ctx);
    } catch (e2) {
      s = '(контекст не сериализуется)';
    }
    lines.push('ctx: ' + s);
  }
  lines.push(e.stack || e.name + ': ' + e.message);
  let entry = scrub(lines.join('\n'));
  if (entry.length > MAX_ENTRY) entry = entry.slice(0, MAX_ENTRY) + '\n… (обрезано)';
  return entry;
}

// Пишет одну запись в журнал. Возвращает путь файла (null при сбое записи).
function logError(tag, err, ctx) {
  try {
    const f = errorsFile();
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true });
    } catch (e2) {
      /* ignore */
    }
    fs.appendFileSync(f, formatEntry(tag, err, ctx) + '\n\n', 'utf8');
    return f;
  } catch (e2) {
    try {
      console.error('[error-log] журнал не записан:', e2 && e2.message);
    } catch (e3) {
      /* ignore */
    }
    return null;
  }
}

module.exports = { MAX_ENTRY, errorsFile, scrub, formatEntry, logError };

if (typeof window !== 'undefined') {
  window.ErrorLog = module.exports;
}
