'use strict';
const fs = require('fs');
const path = require('path');
const { writeAtomic } = require('./settings-center');

const ROOT = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(ROOT, 'config', 'config.json');

let _config = null;
let revision;

function fileRevision() {
  const stat = fs.statSync(CONFIG_PATH, { bigint: true });
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function loadConfig() {
  const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  return JSON.parse(raw.replace(/^\uFEFF/, ''));
}

function getConfig() {
  // A running GUI can outlive a manual key rotation or a write by another LokalAI process.
  const disk = fileRevision();
  if (!_config || disk !== revision) {
    _config = loadConfig();
    revision = disk;
  }
  return _config;
}

function resetConfig() {
  _config = null;
}

// Сохранить текущий конфиг на диск (UI-настройки: лимиты агента и т.п.).
// Возвращает true при успехе.
function saveConfig() {
  if (_config && fileRevision() !== revision) {
    resetConfig();
    throw new Error('Файл настроек изменился на диске. Откройте настройки заново и повторите сохранение.');
  }
  const cfg = _config || loadConfig();
  _config = cfg;
  writeAtomic(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n');
  revision = fileRevision();
  return true;
}

// Относительный путь -> абсолютный от корня проекта.
function resolvePath(p) {
  if (!p) return p;
  if (path.isAbsolute(p)) return p;
  return path.join(ROOT, p);
}

function sandboxPath(cfg = getConfig()) {
  return resolvePath(cfg.safety?.sandboxRoot || cfg.paths?.projectsDir || 'data/projects');
}

function isManagedInstall(root = ROOT) {
  return process.platform === 'win32' && !!process.env.LOCALAPPDATA &&
    path.relative(path.join(process.env.LOCALAPPDATA, 'LokalAI', 'app'), root) === '';
}

function ensureDataDirs() {
  const cfg = getConfig();
  if (!cfg.paths) return;
  for (const key of ['dataDir', 'projectsDir', 'browserProfile']) {
    if (cfg.paths[key]) fs.mkdirSync(resolvePath(cfg.paths[key]), { recursive: true });
  }
}

module.exports = { ROOT, CONFIG_PATH, getConfig, loadConfig, resetConfig, saveConfig, resolvePath, sandboxPath, ensureDataDirs, isManagedInstall };
