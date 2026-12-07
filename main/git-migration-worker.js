'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { DatabaseSync } = require('node:sqlite');

const migrationId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const within = (root, file) => {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');

function home() {
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA || !path.isAbsolute(process.env.LOCALAPPDATA)) {
    throw new Error('Миграция доступна только в Windows');
  }
  return path.join(fs.realpathSync.native(process.env.LOCALAPPDATA), 'LokalAI');
}

function plain(file) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || path.relative(file, fs.realpathSync.native(file))) {
    throw new Error('Перенос через символическую ссылку или junction запрещён: ' + file);
  }
  return stat;
}

function present(file) {
  try { fs.lstatSync(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function lastResult(base, source) {
  try {
    plain(base);
    const folder = path.join(base, 'git-migrations');
    plain(folder);
    const sessions = fs.readdirSync(folder).filter((entry) => migrationId.test(entry));
    const results = [];
    for (const id of sessions) {
      try {
        const session = path.join(folder, id);
        plain(session);
        const file = path.join(session, 'result.json');
        const modified = plain(file).mtimeMs;
        const result = read(file);
        if (result.source === source) results.push({ ...result, modified });
      } catch { /* A session may still be preparing. */ }
    }
    return results.sort((a, b) => b.modified - a.modified)[0];
  } catch { return undefined; }
}

function prepareFolder(base, id) {
  if (!migrationId.test(id)) throw new Error('Некорректный идентификатор миграции');
  const target = path.join(base, 'app');
  if (present(target)) throw new Error('Управляемая установка уже существует. Её данные не будут перезаписаны.');
  const folder = path.join(base, 'git-migrations');
  for (const dir of [base, folder]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir);
    if (!plain(dir).isDirectory()) throw new Error('Недопустимый каталог миграции');
  }
  const transaction = path.join(folder, id);
  fs.mkdirSync(transaction);
  return transaction;
}

function copy(source, destination, observed) {
  const before = plain(source);
  if (before.isDirectory()) {
    fs.mkdirSync(destination);
    for (const entry of fs.readdirSync(source)) {
      if (/^(Singleton(?:Lock|Socket|Cookie)|DevToolsActivePort)$/.test(entry) || (/-shm$/.test(entry) && fs.existsSync(path.join(source, entry.slice(0, -4))))) continue;
      copy(path.join(source, entry), path.join(destination, entry), observed);
    }
  } else {
    if (!before.isFile()) throw new Error('Неподдерживаемый тип файла: ' + source);
    fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
  }
  if (observed) observed.push([source, before]);
}

function confirmUnchanged(observed) {
  for (const [file, before] of observed) {
    const after = plain(file);
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
      throw new Error('Состояние источника изменилось во время копирования. Закройте другие процессы LokalAI.');
    }
  }
}

function snapshot(source, prepared, target, transaction, expectedVersion) {
  if (within(source, target) || within(target, source) || within(source, transaction)) throw new Error('Каталоги миграции пересекаются');
  const sourceConfig = path.join(source, 'config', 'config.json');
  plain(sourceConfig);
  const config = read(sourceConfig);
  const installed = read(path.join(prepared, 'package.json'));
  if (installed.name !== 'lokalai' || installed.version !== expectedVersion) throw new Error('Версия установщика не совпадает с релизом');
  const oldData = path.join(source, 'data');
  const paths = config.paths || {};
  const defaults = { dataDir: 'data', projectsDir: 'data/projects', browserProfile: 'data/browser', sqlite: 'data/lokalai.sqlite' };
  const mappings = [{ source: oldData, relative: 'data' }];
  function location(value, dedicated, file = false) {
    const full = path.resolve(source, value);
    if (within(full, source) || within(full, transaction) || within(full, target)) {
      throw new Error('Каталог пользовательских данных пересекается с каталогом приложения: ' + full);
    }
    const match = mappings.find((item) => item.file ? path.relative(item.source, full) === '' : within(item.source, full));
    if (match) return path.join(match.relative, path.relative(match.source, full));
    mappings.push({ source: full, relative: dedicated, file });
    return dedicated;
  }
  const nextPaths = { ...paths };
  for (const [key, fallback] of Object.entries(defaults)) {
    nextPaths[key] = location(paths[key] || fallback, path.join('data', 'migrated-' + key + (key === 'sqlite' ? '.sqlite' : '')), key === 'sqlite');
  }
  const oldSandbox = config.safety?.sandboxRoot || paths.projectsDir || defaults.projectsDir;
  const sandboxRoot = location(oldSandbox, 'data/migrated-sandbox');
  const backup = path.join(transaction, 'backup');
  fs.mkdirSync(backup);
  const observed = [];
  copy(sourceConfig, path.join(backup, 'config.json'), observed);
  for (const item of mappings) {
    if (!fs.existsSync(item.source)) continue;
    const dest = path.join(backup, item.relative);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    copy(item.source, dest, observed);
    if (item.file && fs.existsSync(item.source + '-wal')) copy(item.source + '-wal', dest + '-wal', observed);
  }
  confirmUnchanged(observed);
  const backupData = path.join(backup, 'data');
  const stageData = path.join(prepared, 'data');
  if (fs.existsSync(backupData)) copy(backupData, stageData);
  else fs.mkdirSync(stageData);
  // Ownership records belong to the running source instance, not the transferred data.
  for (const name of ['engine-state.json', 'supervisor-state.json', 'telegram-turn-lock.sqlite',
    'telegram-turn-lock.sqlite-wal', 'telegram-turn-lock.sqlite-shm']) {
    fs.rmSync(path.join(stageData, name), { force: true });
  }
  const mapPath = (value) => {
    if (typeof value !== 'string' || !path.isAbsolute(value)) return value;
    const item = mappings.find((entry) => entry.file ? path.relative(entry.source, value) === '' : within(entry.source, value));
    return item ? path.join(target, item.relative, path.relative(item.source, value)) : value;
  };
  const migrateEngine = (value) => {
    if (!value || typeof value !== 'object') return;
    for (const key of ['executable', 'model', 'cwd', 'dockerExecutable']) value[key] = mapPath(value[key]);
    if (Array.isArray(value.args)) value.args = value.args.map(mapPath);
    if (value.localGguf) migrateEngine(value.localGguf);
    if (value.profile) migrateEngine(value.profile);
    if (value.previousGgufEngine) migrateEngine(value.previousGgufEngine);
  };
  migrateEngine(config.engine);
  migrateEngine(config.engineProfiles?.legacy);
  for (const profile of Object.values(config.engineProfiles?.entries || {})) migrateEngine(profile);
  config.paths = nextPaths;
  config.safety = { ...config.safety, sandboxRoot };
  for (const key of ['allowedReadPaths', 'allowedWritePaths']) {
    if (Array.isArray(config.safety[key])) config.safety[key] = config.safety[key].map(mapPath);
  }
  config.app.version = expectedVersion;
  write(path.join(prepared, 'config', 'config.json'), config);

  const permissions = path.join(stageData, 'workspace-permissions.json');
  if (fs.existsSync(permissions)) {
    const saved = read(permissions);
    for (const project of Object.values(saved.projects || {})) {
      const replacement = mapPath(project.root);
      if (replacement === project.root) continue;
      const previous = plain(project.root);
      const current = plain(path.join(prepared, path.relative(target, replacement)));
      if (!current.isDirectory() || previous.dev !== project.device || previous.ino !== project.inode) {
        throw new Error('Изменилась идентичность рабочей директории проекта: ' + project.root);
      }
      Object.assign(project, { root: replacement, device: current.dev, inode: current.ino });
    }
    if (saved.retiredRoots) saved.retiredRoots = saved.retiredRoots.map(mapPath);
    write(permissions, saved);
  }
  const dbPath = path.join(prepared, nextPaths.sqlite);
  if (fs.existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath);
    try {
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('Копия SQLite повреждена');
      if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='orchestration'").get()) {
        const save = db.prepare('UPDATE orchestration SET state=? WHERE conv_id=?');
        for (const { conv_id, state } of db.prepare('SELECT conv_id, state FROM orchestration').all()) {
          const run = JSON.parse(state);
          const root = mapPath(run.root);
          if (root !== run.root) save.run(JSON.stringify({ ...run, root }), conv_id);
        }
      }
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally { db.close(); }
  }
  return backup;
}

function start(executable, args, cwd, env) {
  const child = spawn(executable, args, { cwd, env, detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
  return child;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

async function promote(prepared, target, transaction, boot) {
  if (present(target)) throw new Error('Управляемая установка появилась во время миграции');
  fs.renameSync(prepared, target);
  try {
    if (!await boot()) throw new Error('Управляемая установка не подтвердила запуск');
  } catch (error) {
    fs.renameSync(target, path.join(transaction, 'failed-app'));
    throw error;
  }
}

async function run(source, id, parentPid, previousExe, expectedVersion) {
  if (!migrationId.test(id) || !Number.isSafeInteger(parentPid) || parentPid <= 0) throw new Error('Некорректная сессия миграции');
  const base = home();
  const target = path.join(base, 'app');
  const transaction = path.join(base, 'git-migrations', id);
  const prepared = path.join(transaction, 'prepared');
  for (const dir of [base, path.dirname(transaction), transaction, prepared]) plain(dir);
  const sourceEnv = { ...process.env };
  const env = { ...sourceEnv };
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') || 'PATH';
  env[pathKey] = [path.join(target, 'runtime', 'node'), env[pathKey]].filter(Boolean).join(path.delimiter);
  const browserCache = path.join(base, 'cache', 'playwright');
  if (fs.existsSync(browserCache)) env.PLAYWRIGHT_BROWSERS_PATH = browserCache;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.LOKALAI_MIGRATION_ID;
  const stateFile = path.join(transaction, 'result.json');
  const deadline = Date.now() + 30000;
  while (alive(parentPid) && Date.now() < deadline) await delay(250);
  if (alive(parentPid)) {
    write(stateFile, { source, status: 'failed', error: 'Дождитесь закрытия исходного приложения.' });
    return;
  }
  try {
    snapshot(source, prepared, target, transaction, expectedVersion);
    await promote(prepared, target, transaction, async () => {
      const ready = path.join(transaction, 'ready');
      const exe = path.join(target, 'node_modules', 'electron', 'dist', 'electron.exe');
      const child = start(exe, [target], target, { ...env, LOKALAI_MIGRATION_BOOT: id });
      const until = Date.now() + 60000;
      while (child.pid && child.exitCode === null && child.signalCode === null && Date.now() < until) {
        if (fs.existsSync(ready)) return true;
        await delay(250);
      }
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        child.kill();
        const stop = Date.now() + 8000;
        while (alive(child.pid) && Date.now() < stop) await delay(100);
      }
      return false;
    });
  } catch (error) {
    write(stateFile, { source, status: 'failed', error: error.message });
    start(previousExe, [source], source, sourceEnv);
    return;
  }
  write(stateFile, { source, status: 'done', version: expectedVersion });
}

if (require.main === module) {
  const [source, id, pid, executable, version] = process.argv.slice(2);
  run(source, id, Number(pid), executable, version).catch((error) => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { home, prepareFolder, snapshot, promote, migrationId, lastResult };
