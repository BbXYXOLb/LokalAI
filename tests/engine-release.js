'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { validate, effective, wslLaunch, wslLaunchArgs, wslStop } = require('../core/engine-profiles');
const { buildVersion } = require('../scripts/release-version');
const { portOpen } = require('../core/engine');

test('custom WSL profiles preserve literal CUDA, context, arguments and paths', () => {
  const profile = validate({ type: 'wsl', name: 'Qwen', distro: 'Ubuntu-24.04',
    executable: "/home/user/скрипт с 'кавычкой'", model: '/mnt/d/Модели/a.gguf',
    env: { LD_LIBRARY_PATH: '/usr/local/cuda-13.1/lib64', PI2_CTX: '131072' }, args: ['$(echo injected)'] });
  const result = effective(profile, { apiKey: 'fixture', contextSize: 131072, localGguf: {} });
  assert.equal(result.apiKey, 'fixture');
  assert.equal(effective({ ...profile, keyRef: 'none' }, { apiKey: 'fixture' }).apiKey, '');
  assert.equal(result.contextSize, 131072);
  assert.equal(result.localGguf, null);
  const command = wslLaunch(profile, {}, 'fixture', '/tmp/lokalai-fixture/pid');
  assert.match(command, /setsid/);
  assert.match(command, /'PI2_CTX=131072'/);
  assert.match(command, /'\$\(echo injected\)'/);
  assert.match(wslStop('fixture', '/tmp/pid'), /\/proc\/\$pid\/environ/);
  assert.doesNotMatch(wslStop('fixture', '/tmp/pid'), /pkill|shutdown/);
  assert.throws(() => validate({ ...profile, env: { API_KEY: 'secret' } }), /секрет/);
  assert.throws(() => validate({ ...profile, executable: '~/script' }), /абсолютный/);
  if (process.platform !== 'win32') execFileSync('bash', ['-n'], { input: command });
});

test('TCP occupation checks a real socket even without a model readiness response', async (t) => {
  const server = require('node:net').createServer((socket) => socket.end());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  assert.equal(await portOpen('127.0.0.1', server.address().port), true);
});

test('release versions remain stable across reruns and publication depends on the Windows build', () => {
  assert.equal(buildVersion('0.4.0-rc.1', 'rc', 125), '0.4.0-rc.125');
  assert.equal(buildVersion('0.4.0-rc.1', 'nightly', 125), '0.4.0-nightly.125');
  assert.notEqual(buildVersion('0.4.0-rc.1', 'rc', 125), buildVersion('0.4.0-rc.1', 'rc', 126));
  assert.throws(() => buildVersion('0.4.0', 'stable', 125));
  const workflow = fs.readFileSync(require.resolve('../.github/workflows/windows-release.yml'), 'utf8');
  assert.match(workflow, /publish:[\s\S]*needs: \[build, package, sandbox\]/);
  assert.match(workflow, /build:[\s\S]*runs-on: windows-latest[\s\S]*npm test/);
  assert.match(workflow, /git merge-base --is-ancestor HEAD origin\/main/);
  assert.match(workflow, /gh release create[^\n]*--draft/);
  assert.doesNotMatch(workflow, /--clobber/);
});

test('native engine starts once, waits for the model API and only stops its own child', async (t) => {
  const path = require('node:path');
  const os = require('node:os');
  const { once } = require('node:events');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lokalai-engine-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.cpSync(path.join(__dirname, '../core'), path.join(base, 'core'), { recursive: true });
  fs.mkdirSync(path.join(base, 'config'));
  const serverName = path.join(base, 'локальная модель.js');
  fs.writeFileSync(serverName, `
    require('node:http').createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(req.url === '/health' ? {status:'ok'} : {data:[{id:'sample'}]}));
    }).listen(Number(process.argv[2]), '127.0.0.1');
  `);
  const blocker = require('node:http').createServer((req, res) => res.writeHead(404).end());
  blocker.listen(0, '127.0.0.1');
  await once(blocker, 'listening');
  const port = blocker.address().port;
  const profile = validate({ type: 'native-llama', name: 'fixture', executable: process.execPath,
    args: [serverName, String(port)], port, modelId: 'sample', readyTimeoutSec: 8 });
  fs.writeFileSync(path.join(base, 'config', 'config.json'), JSON.stringify({ engine: effective(profile, {}) }));
  const engine = require(path.join(base, 'core', 'engine.js'));
  try { await assert.rejects(() => engine.start(), /Порт/); }
  finally { await new Promise((resolve) => blocker.close(resolve)); }
  try {
    assert.equal((await engine.start()).started, true);
    assert.equal((await engine.start()).reused, true);
    assert.equal((await engine.status()).model, 'sample');
    assert.equal((await engine.stop()).stopped, true);
    assert.equal(await engine.portOpen('127.0.0.1', port), false);
    assert.equal((await engine.stop()).stopped, false);
  } finally { engine.stopOwnedGguf(); }
});


test('WSL command runs the original script in foreground and returns its real exit code', { skip: process.platform === 'win32' }, (t) => {
  const { spawnSync } = require('node:child_process');
  const path = require('node:path');
  const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'lokalai-wsl-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const script = path.join(folder, "скрипт с 'кавычкой'");
  fs.writeFileSync(script, 'printf "%s|%s|%s\n" "$PWD" "$PI2_CTX" "$1"\nprintf "ошибка запуска\n" >&2\nexit 23\n');
  const profile = validate({ type: 'wsl', name: 'fixture', distro: 'Ubuntu', cwd: folder, executable: script,
    env: { PI2_CTX: '131072' }, args: ['аргумент с пробелами'] });
  const result = spawnSync('bash', ['-lc', wslLaunch(profile, {}, 'fixture', path.join(folder, 'lease', 'pid'))],
    { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 23);
  assert.equal(result.stdout.trim(), folder + '|131072|аргумент с пробелами');
  assert.match(result.stderr, /ошибка запуска/);
  assert.match(fs.readFileSync(path.join(folder, 'lease', 'pid'), 'utf8'), /^\d+\n$/);
  fs.writeFileSync(script, '#!/bin/sh\nprintf "%s|%s|%s\\n" "$PWD" "$PI2_CTX" "$1"\nexit 23\n', { mode: 0o700 });
  fs.chmodSync(script, 0o700);
  const args = wslLaunchArgs(profile, {}, 'fixture', path.join(folder, 'direct', 'pid'));
  assert.deepEqual(args.slice(0, 5), ['-d', 'Ubuntu', '--cd', folder, '--exec']);
  const direct = spawnSync(args[5], args.slice(6), { cwd: args[3], encoding: 'utf8', timeout: 5000 });
  assert.equal(direct.status, 23);
  assert.equal(direct.stdout.trim(), folder + '|131072|аргумент с пробелами');
});
