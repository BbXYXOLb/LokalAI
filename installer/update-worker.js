'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const roots = ['core', 'main', 'renderer', 'telegram', 'package.json', 'package-lock.json'];
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const exists = (file) => fs.existsSync(file);
const remove = (file) => fs.rmSync(file, { recursive: true, force: true });
const version = (dir) => read(path.join(dir, 'package.json')).version;

function write(file, value) {
  const temp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally { remove(temp); }
}

function layout(root) {
  const home = path.join(path.dirname(root), 'app-updates');
  return {
    home, pending: path.join(home, 'launch.json'), journal: path.join(home, 'transaction.json'), work: path.join(home, 'transaction'),
    previous: path.join(home, 'previous'), dataBackup: path.join(home, 'data-backup'), history: path.join(home, 'history.json'),
  };
}

function history(loc, event) {
  let records = [];
  if (exists(loc.history)) {
    try {
      const list = read(loc.history);
      if (Array.isArray(list)) records = list;
    } catch { /* Start a fresh history. */ }
  }
  write(loc.history, [{ at: Date.now(), ...event }, ...records].slice(0, 40));
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

function bytesUnder(file) {
  const info = fs.lstatSync(file);
  if (!info.isDirectory()) return info.isFile() ? info.size : 0;
  return fs.readdirSync(file).reduce((sum, name) => sum + bytesUnder(path.join(file, name)), 0);
}

function recover(root, force = false) {
  const loc = layout(root);
  if (!force && exists(loc.pending)) {
    const launch = read(loc.pending);
    if ((Number.isInteger(launch.pid) && launch.pid > 0 && alive(launch.pid)) ||
        Date.now() - launch.at < 30000) return false;
    remove(loc.pending);
  }
  if (!exists(loc.journal)) return true;
  const journal = read(loc.journal);
  const live = (pid) => Number.isInteger(pid) && pid > 0 && alive(pid);
  if (!force && (live(journal.pid) || (!journal.committed && live(journal.childPid)))) return false;
  const old = path.join(loc.work, 'old');
  if (journal.committed) {
    // When a move succeeds the source disappears, so rerunning finalization is safe.
    for (const [source, target] of [[old, loc.previous], [path.join(loc.work, 'snapshot'), loc.dataBackup]]) {
      if (!exists(source)) continue;
      remove(target);
      fs.renameSync(source, target);
    }
  } else {
    for (const name of roots) {
      const saved = path.join(old, name);
      if (!exists(saved)) continue;
      const installed = path.join(root, name);
      remove(installed);
      fs.renameSync(saved, installed);
    }
    try { history(loc, { status: 'restored', version: journal.from, target: journal.to }); } catch { /* Recovery must remain available. */ }
  }
  remove(loc.work);
  remove(loc.journal);
  return true;
}

async function apply(root, stage, sqliteFile, boot) {
  const loc = layout(root);
  fs.mkdirSync(loc.home, { recursive: true });
  if (exists(loc.journal)) throw new Error('Already updating');
  if (path.relative(root, fs.realpathSync.native(root)) || path.relative(loc.home, fs.realpathSync.native(loc.home)) ||
      path.dirname(stage) !== loc.home || !/^stage-[a-f0-9-]+$/.test(path.basename(stage)) ||
      path.relative(stage, fs.realpathSync.native(stage))) throw new Error('Unexpected installation paths');
  for (const name of roots) {
    for (const dir of [root, stage]) {
      const file = path.join(dir, name);
      if (fs.lstatSync(file).isSymbolicLink()) throw new Error('Linked program file');
    }
  }
  const data = path.join(root, 'data');
  const sources = [data, path.join(root, 'config')];
  if (sqliteFile && path.relative(data, sqliteFile).startsWith('..')) {
    sources.push(sqliteFile, sqliteFile + '-wal', sqliteFile + '-shm');
  }
  const backupSources = sources.filter(exists);
  const disk = fs.statfsSync(loc.home);
  if (disk.bavail * disk.bsize < backupSources.reduce((sum, file) => sum + bytesUnder(file), 0) + 32 * 1024 * 1024) {
    throw new Error('Not enough disk space for update backup');
  }
  const transaction = { pid: process.pid, from: version(root), to: version(stage), committed: false };
  remove(loc.work);
  const old = path.join(loc.work, 'old');
  const snapshot = path.join(loc.work, 'snapshot');
  fs.mkdirSync(old, { recursive: true });
  fs.mkdirSync(snapshot);
  write(loc.journal, transaction);
  try {
    backupSources.forEach((source, i) => fs.cpSync(source, path.join(snapshot, String(i)), { recursive: true, errorOnExist: true, force: false }));
    write(path.join(snapshot, 'paths.json'), backupSources);
    for (const name of roots) {
      fs.renameSync(path.join(root, name), path.join(old, name));
      fs.renameSync(path.join(stage, name), path.join(root, name));
    }
    if (!await boot((pid) => {
      transaction.childPid = pid;
      write(loc.journal, transaction);
    })) throw new Error('New application did not signal readiness');
  } catch (error) {
    recover(root, true);
    throw error;
  }
  transaction.committed = true;
  write(loc.journal, transaction);
  recover(root, true);
  history(loc, { status: 'installed', version: transaction.to, previous: transaction.from });
}

function startElectron(executable, root, env) {
  const child = spawn(executable, [root], { cwd: root, detached: true, stdio: 'ignore', windowsHide: true, env });
  child.on('error', () => {});
  child.unref();
  return child;
}

async function run(root, stage, executable, parentPid, sqliteFile, gateFile) {
  const loc = layout(root);
  write(loc.pending, { pid: process.pid, at: Date.now() });
  const ready = path.join(loc.home, 'ready-' + randomUUID());
  const until = Date.now() + 20000;
  while (alive(parentPid) && Date.now() < until) await delay(250);
  if (alive(parentPid)) throw new Error('Application still running');
  const { DatabaseSync } = require('node:sqlite');
  let gate;
  let committed = false;
  try {
    gate = new DatabaseSync(gateFile);
    gate.exec('PRAGMA busy_timeout=1000; BEGIN EXCLUSIVE');
    await apply(root, stage, sqliteFile, async (recordChild) => {
      const child = startElectron(executable, root, { ...process.env, LOKALAI_UPDATE_READY: ready });
      if (child.pid) recordChild(child.pid);
      const deadline = Date.now() + 45000;
      do {
        if (exists(ready)) return true;
        if (!child.pid || child.exitCode !== null) return false;
        await delay(250);
      } while (Date.now() < deadline);
      child.kill();
      const stopping = Date.now() + 5000;
      while (alive(child.pid) && Date.now() < stopping) await delay(100);
      return false;
    });
    committed = true;
  } finally {
    gate?.close();
    remove(ready);
    remove(loc.pending);
    remove(stage);
    if (!committed) startElectron(executable, root, process.env);
  }
}

if (require.main === module) {
  const [action, root, stage, executable, pid, sqliteFile, gateFile] = process.argv.slice(2);
  if (action === 'recover') {
    try { if (!recover(root)) process.exitCode = 20; }
    catch { process.exitCode = 21; }
  } else if (action === 'apply') {
    run(root, stage, executable, Number(pid), sqliteFile, gateFile).catch(() => {
      try { remove(layout(root).pending); history(layout(root), { status: 'failed' }); } catch { /* Leave the recovery journal intact. */ }
      process.exitCode = 1;
    });
  }
}
module.exports = { apply, recover, layout };
