'use strict';

const fs = require('node:fs');
const path = require('node:path');
const config = require('../core/config');

const levels = ['DEBUG', 'INFO', 'WARN', 'ERROR'];
const maxSize = 1024 * 1024;
const backups = 3;

function directory() {
  return path.join(config.resolvePath(config.getConfig().paths?.dataDir || 'data'), 'logs');
}

function write(level, record) {
  try {
    if (!levels.includes(level) || (level === 'DEBUG' && !config.getConfig().diagnostics?.verbose)) return;
    const dir = directory();
    const file = path.join(dir, 'lokalai.log');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.existsSync(file) && fs.statSync(file).size >= maxSize) {
      fs.rmSync(file + '.' + backups, { force: true });
      for (let n = backups - 1; n >= 1; n--) {
        if (fs.existsSync(file + '.' + n)) fs.renameSync(file + '.' + n, file + '.' + (n + 1));
      }
      fs.renameSync(file, file + '.1');
    }
    fs.appendFileSync(file, JSON.stringify({ ...record, time: new Date().toISOString(), level }) + '\n', { mode: 0o600 });
  } catch {
    // Diagnostic output must never hide the original failure.
    console.error('[LokalAI] Не удалось записать диагностический журнал');
  }
}

function recent() {
  const file = path.join(directory(), 'lokalai.log');
  const records = [];
  for (const candidate of [file + '.1', file]) {
    try {
      for (const line of fs.readFileSync(candidate, 'utf8').trim().split('\n')) {
        try {
          const record = JSON.parse(line);
          if (record.id && ['ERROR', 'WARN'].includes(record.level)) records.push(record);
        } catch { /* An interrupted write may leave an incomplete line. */ }
      }
    } catch { /* A fresh installation has no log yet. */ }
  }
  return records.slice(-100);
}

module.exports = { directory, write, recent };
