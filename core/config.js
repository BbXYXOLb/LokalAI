'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(ROOT, 'config', 'config.json');

let _config = null;

function loadConfig() {
  const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  return JSON.parse(raw);
}

function getConfig() {
  if (!_config) _config = loadConfig();
  return _config;
}

function resetConfig() {
  _config = null;
}

// Относительный путь -> абсолютный от корня проекта.
function resolvePath(p) {
  if (!p) return p;
  if (path.isAbsolute(p)) return p;
  return path.join(ROOT, p);
}

function ensureDataDirs() {
  const cfg = getConfig();
  if (!cfg.paths) return;
  for (const key of ['dataDir', 'projectsDir', 'browserProfile']) {
    if (cfg.paths[key]) fs.mkdirSync(resolvePath(cfg.paths[key]), { recursive: true });
  }
}

module.exports = { ROOT, CONFIG_PATH, getConfig, loadConfig, resetConfig, resolvePath, ensureDataDirs };
