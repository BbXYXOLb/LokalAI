'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { selectRelease, download, lockMatches } = require('../main/app-updates');
const { apply, recover, layout } = require('../installer/update-worker');
const { roots, pack, unpack } = require('../core/update-package');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'lokalai-update-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

const assetName = 'LokalAI-Update-win-x64.json.gz';
const assetUrl = (tag) => 'https://github.com/BbXYXOLb/LokalAI/releases/download/v' + tag + '/' + assetName;
const release = (tag, url = assetUrl(tag)) => ({
  tag_name: 'v' + tag, prerelease: tag.includes('-'), assets: [{
    name: assetName, browser_download_url: url, digest: 'sha256:' + 'a'.repeat(64), size: 5,
  }],
});

test('release discovery filters channels, stale versions and untrusted assets', () => {
  const releases = [release('0.4.0-nightly.1'), release('0.3.2-rc.2'), release('0.3.2-rc.10'), release('0.3.1'),
    release('0.4.0', 'https://example.test/asset'), { ...release('0.4.0'), draft: true }];
  assert.equal(selectRelease(releases, '0.3.0', 'stable').value, '0.3.1');
  assert.equal(selectRelease(releases, '0.3.0', 'rc').value, '0.3.2-rc.10');
  assert.equal(selectRelease(releases, '0.3.0', 'nightly').value, '0.4.0-nightly.1');
  assert.equal(selectRelease(releases, '0.3.1', 'stable'), null);
});

test('download verifies digest and refuses redirect outside the GitHub asset hosts', async () => {
  const bytes = Buffer.from('asset');
  const candidate = { url: assetUrl('0.3.1'), size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  assert.deepEqual(await download(candidate, () => {}, async () => new Response(bytes)), bytes);
  await assert.rejects(download({ ...candidate, sha256: 'x' }, () => {}, async () => new Response(bytes)), /SHA-256/);
  let requests = 0;
  await assert.rejects(download(candidate, () => {}, async () => {
    requests++;
    return Response.redirect('https://example.test/package');
  }), /Недоверенный адрес/);
  assert.equal(requests, 1);
});

test('package rejects traversal, aliases and case collisions on Windows', (t) => {
  const home = fixture(t);
  for (const files of [
    [['core/../../data/escape', '']],
    [['main/file.js:stream', '']],
    [['core/a.js', ''], ['core/A.js', '']],
    [['renderer/CON.txt', '']],
    [['main\\main.js', '']],
    [['C:/evil.txt', '']],
  ]) {
    const bytes = zlib.gzipSync(JSON.stringify({ format: 1, files }));
    assert.throws(() => unpack(bytes, path.join(home, 'target')), /Недопустимый путь/);
  }
  assert.ok(!fs.existsSync(path.join(home, 'data')));
});

function installed(dir, version) {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of roots.filter((root) => !root.endsWith('.json'))) {
    fs.mkdirSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, name, name === 'renderer' ? 'index.html' : 'main.js'), version);
  }
  const metadata = { name: 'lokalai', version };
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(metadata));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ ...metadata, packages: { '': metadata } }));
}

test('two versions swap after closed SQLite, keep user settings and roll back a failed boot', async (t) => {
  const home = fixture(t);
  const root = path.join(home, 'app');
  const loc = layout(root);
  installed(root, '0.3.0');
  fs.mkdirSync(path.join(root, 'data'));
  fs.mkdirSync(path.join(root, 'config'));
  fs.writeFileSync(path.join(root, 'config', 'config.json'), '{"custom":true}');
  const retainedFiles = ['data/projects/report.xlsx', 'data/checkpoint.json', 'data/model-profiles.json', 'data/workspace-permissions.json'];
  fs.mkdirSync(path.join(root, 'data', 'projects'));
  for (const file of retainedFiles) fs.writeFileSync(path.join(root, file), 'saved:' + file);
  const dbPath = path.join(root, 'data', 'history.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE messages (content TEXT); INSERT INTO messages VALUES ('saved conversation')");
  db.close();
  fs.mkdirSync(loc.home);
  const sources = path.join(home, 'sources');
  installed(sources, '0.3.1-rc.1');
  const bundle = path.join(home, 'bundle.gz');
  pack(sources, bundle);
  const stage = path.join(loc.home, 'stage-1');
  unpack(fs.readFileSync(bundle), stage);
  assert.ok(lockMatches(root, stage));

  await apply(root, stage, dbPath, async () => {
    assert.equal(fs.readFileSync(path.join(root, 'main', 'main.js'), 'utf8'), '0.3.1-rc.1');
    return true;
  });
  for (const file of retainedFiles) assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), 'saved:' + file);
  const retained = new DatabaseSync(dbPath);
  assert.equal(retained.prepare('SELECT content FROM messages').get().content, 'saved conversation');
  retained.close();
  assert.equal(fs.readFileSync(path.join(root, 'config', 'config.json'), 'utf8'), '{"custom":true}');
  assert.ok(fs.existsSync(path.join(loc.dataBackup, '0', 'history.sqlite')));

  const broken = path.join(loc.home, 'stage-2');
  installed(broken, '0.3.2');
  await assert.rejects(apply(root, broken, dbPath, async () => false), /readiness/);
  assert.equal(fs.readFileSync(path.join(root, 'main', 'main.js'), 'utf8'), '0.3.1-rc.1');
  assert.equal(JSON.parse(fs.readFileSync(path.join(loc.previous, 'package.json'))).version, '0.3.0');
  assert.equal(recover(root), true);
  assert.equal(JSON.parse(fs.readFileSync(loc.history, 'utf8'))[0].status, 'restored');
});

test('launcher recovery reverses a partially applied transaction after a worker crash', (t) => {
  const home = fixture(t);
  const root = path.join(home, 'app');
  const loc = layout(root);
  installed(root, '0.3.0');
  const backup = path.join(loc.work, 'old');
  fs.mkdirSync(backup, { recursive: true });
  fs.renameSync(path.join(root, 'main'), path.join(backup, 'main'));
  fs.mkdirSync(path.join(root, 'main'));
  fs.writeFileSync(path.join(root, 'main', 'main.js'), 'incomplete replacement');
  fs.writeFileSync(loc.journal, JSON.stringify({ from: '0.3.0', to: '0.3.1', committed: false }));
  assert.equal(recover(root), true);
  assert.equal(fs.readFileSync(path.join(root, 'main', 'main.js'), 'utf8'), '0.3.0');
  assert.equal(fs.existsSync(loc.journal), false);
});

test('Nightly is numeric and selectable from Stable and RC of the same base', () => {
  const versions = ['0.4.0-rc.120', '0.4.0-nightly.110', '0.4.0', '0.4.0-nightly.109', '0.4.0-nightly.99'].map(tag => release(tag));
  for (const current of ['0.4.0', '0.3.1', '0.4.0-rc.85', '0.4.0-nightly.109']) {
    assert.equal(selectRelease(versions, current, 'nightly').value, '0.4.0-nightly.110');
  }
  assert.equal(selectRelease(versions, '0.4.0-nightly.110', 'nightly'), null);
  assert.equal(selectRelease(versions, '0.5.0', 'nightly'), null);
  assert.equal(selectRelease(versions, '0.4.0', 'stable'), null);
  assert.equal(selectRelease([...versions, release('0.4.0-nightly.1000')], '0.4.0-nightly.110', 'nightly').value, '0.4.0-nightly.1000');
});

test('retry a broken transfer, retain verified package during active task and link exact installer', async t => {
  const root = path.join(fixture(t), 'app');
  installed(root, '0.4.0-nightly.109');
  fs.mkdirSync(path.join(root, 'runtime/node'), { recursive: true });
  fs.writeFileSync(path.join(root, 'runtime/node/node.exe'), '');
  const target = path.join(path.dirname(root), 'next');
  const version = '0.4.0-nightly.110';
  installed(target, version);
  const output = path.join(path.dirname(root), 'test.gz');
  pack(target, output);
  const bytes = fs.readFileSync(output);
  const item = release(version);
  Object.assign(item.assets[0], { size: bytes.length, digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex') });
  const exe = 'LokalAI-Setup-win-x64.exe';
  item.assets.push({ ...item.assets[0], name: exe, browser_download_url: assetUrl(version).replace(assetName, exe) });
  let downloads = 0;
  t.mock.method(global, 'fetch', async url => {
    if (String(url).startsWith('https://api.github.com/')) return Response.json([item]);
    if (++downloads === 1) return new Response(new ReadableStream({
      start(controller) { controller.enqueue(bytes.subarray(0, 10)); },
      pull(controller) { controller.error(new Error('terminated')); },
    }));
    return new Response(bytes);
  });
  const config = require('../core/config');
  t.mock.method(config, 'isManagedInstall', () => true);
  delete require.cache[require.resolve('../main/app-updates')];
  t.after(() => { delete require.cache[require.resolve('../main/app-updates')]; });
  let gates = 0;
  const updates = require('../main/app-updates').createUpdates({
    root, current: '0.4.0-nightly.109', emit() {},
    async applyWhenIdle() { gates++; throw new Error('Активная задача'); },
  });
  assert.equal((await updates.check('nightly')).state, 'available');
  const failure = await updates.start(false, false, true);
  assert.match(failure.error, /соединения/);
  assert.equal(failure.latest.installer.url, item.assets[1].browser_download_url);
  assert.equal((await updates.start(false, false, true)).state, 'downloaded');
  assert.equal(gates, 0);
  const waiting = await updates.start();
  assert.equal(waiting.state, 'downloaded');
  assert.match(waiting.error, /Активная/);
  assert.equal(gates, 1);
  assert.equal(downloads, 2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).version, '0.4.0-nightly.109');
});
