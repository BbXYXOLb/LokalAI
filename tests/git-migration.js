'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const { prepareFolder, snapshot, promote } = require('../main/git-migration-worker');
const { selectRelease } = require('../main/app-updates');

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'lokalai-перенос-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const source = path.join(temp, 'исходники');
  const base = path.join(temp, 'LokalAI');
  const target = path.join(base, 'app');
  const transaction = prepareFolder(base, randomUUID());
  const prepared = path.join(transaction, 'prepared');
  const version = '0.4.0-rc.86';
  function put(root, relative, value) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  }
  put(prepared, 'package.json', { name: 'lokalai', version });
  fs.mkdirSync(path.join(prepared, 'config'));
  return { temp, source, base, target, transaction, prepared, version, put };
}

test('migrates Cyrillic paths, WAL, project identities and model references without changing source', async (t) => {
  const { temp, source, target, transaction, prepared, version, put } = fixture(t);
  const localModel = path.join(temp, 'веса.gguf');
  const project = path.join(source, 'data', 'projects', 'Проект');
  const sqlite = path.join(source, 'data', 'lokalai.sqlite');
  put(source, '.git/HEAD', 'ref: refs/heads/main');
  put(source, 'data/browser/Default/Cookies', 'saved browser state');
  put(source, 'data/projects/Проект/checkpoint.json', 'completed');
  put(temp, 'веса.gguf', 'weights');
  const { dev, ino } = fs.statSync(project);
  put(source, 'data/workspace-permissions.json', { projects: { pr: { root: project, device: dev, inode: ino, trusted: true } } });
  put(source, 'config/config.json', { app: { version: '0.4.0-rc.85' }, paths: { sqlite }, engine: { localGguf: { model: localModel } } });
  const oldConfig = fs.readFileSync(path.join(source, 'config/config.json'));
  const db = new DatabaseSync(sqlite);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE messages (text); CREATE TABLE orchestration (conv_id, state); INSERT INTO messages VALUES ('Диалог')");
    db.prepare('INSERT INTO orchestration VALUES (1, ?)').run(JSON.stringify({ root: project, completed: 3 }));
    const backup = snapshot(source, prepared, target, transaction, version);
    assert.ok(fs.statSync(path.join(backup, 'data/lokalai.sqlite-wal')).size > 0);
    await promote(prepared, target, transaction, async () => true);
  } finally { db.close(); }
  assert.deepEqual(fs.readFileSync(path.join(source, 'config/config.json')), oldConfig);
  assert.equal(fs.readFileSync(path.join(source, '.git/HEAD'), 'utf8'), 'ref: refs/heads/main');
  assert.equal(fs.readFileSync(path.join(target, 'data/browser/Default/Cookies'), 'utf8'), 'saved browser state');
  assert.equal(fs.readFileSync(path.join(target, 'data/projects/Проект/checkpoint.json'), 'utf8'), 'completed');
  const config = JSON.parse(fs.readFileSync(path.join(target, 'config/config.json'), 'utf8'));
  assert.equal(config.engine.localGguf.model, localModel);
  const permissions = JSON.parse(fs.readFileSync(path.join(target, 'data/workspace-permissions.json'), 'utf8')).projects.pr;
  assert.equal(permissions.inode, fs.statSync(permissions.root).ino);
  assert.equal(permissions.trusted, true);
  const migrated = new DatabaseSync(path.join(target, config.paths.sqlite));
  try {
    assert.equal(migrated.prepare('SELECT text FROM messages').get().text, 'Диалог');
    assert.deepEqual(JSON.parse(migrated.prepare('SELECT state FROM orchestration').get().state),
      { root: permissions.root, completed: 3 });
  } finally { migrated.close(); }
});

test('rejects project junctions and preserves both the Git copy and any existing managed copy', async (t) => {
  const { temp, source, base, target, transaction, prepared, version, put } = fixture(t);
  put(source, 'config/config.json', { app: {}, paths: {} });
  fs.mkdirSync(path.join(source, 'data'));
  fs.mkdirSync(path.join(temp, 'external'));
  fs.symlinkSync(path.join(temp, 'external'), path.join(source, 'data', 'alias'), 'junction');
  assert.throws(() => snapshot(source, prepared, target, transaction, version), /junction/);
  assert.equal(fs.existsSync(target), false);
  await assert.rejects(promote(prepared, target, transaction, async () => false), /не подтвердила/);
  assert.ok(fs.existsSync(path.join(transaction, 'failed-app/package.json')));
  put(target, 'existing.txt', 'existing');
  assert.throws(() => prepareFolder(base, randomUUID()), /уже существует/);
  assert.equal(fs.readFileSync(path.join(target, 'existing.txt'), 'utf8'), 'existing');
  assert.ok(fs.lstatSync(path.join(source, 'data', 'alias')).isSymbolicLink());
});

test('offers only a release with a trusted migration marker for the chosen channel', () => {
  const tag = 'v0.4.0-rc.86';
  const names = ['LokalAI-Update-win-x64.json.gz', 'LokalAI-Setup-win-x64.exe', 'LokalAI-Git-Migration-v1.json'];
  const release = { tag_name: tag, prerelease: true, assets: names.map((name) => ({
    name, size: 23, digest: 'sha256:' + 'a'.repeat(64),
    browser_download_url: 'https://github.com/BbXYXOLb/LokalAI/releases/download/' + tag + '/' + name,
  })) };
  assert.equal(selectRelease([release], '0.4.0-rc.86', 'rc', true)?.value, '0.4.0-rc.86');
  assert.equal(selectRelease([release], '0.4.0-rc.85', 'stable', true), null);
  release.assets.pop();
  assert.equal(selectRelease([release], '0.4.0-rc.85', 'rc', true), null);
});
