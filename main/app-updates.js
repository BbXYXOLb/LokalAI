'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { isManagedInstall } = require('../core/config');
const { maxAsset, maxDecoded, unpack } = require('../core/update-package');

const assetName = 'LokalAI-Update-win-x64.json.gz';
const repository = 'BbXYXOLb/LokalAI';
const channels = ['stable', 'rc', 'nightly'];
const origins = new Set(['https://github.com', 'https://release-assets.githubusercontent.com', 'https://objects.githubusercontent.com']);

function version(value) {
  const match = /^(\d{1,8})\.(\d{1,8})\.(\d{1,8})(?:-(nightly|rc)\.(\d{1,12}))?$/.exec(value);
  return match && { value, channel: match[4] || 'stable',
    order: [+match[1], +match[2], +match[3], match[4] === 'nightly' ? 0 : match[4] === 'rc' ? 1 : 2, +(match[5] || 0)] };
}

function compare(a, b) {
  for (let i = 0; i < a.order.length; i++) if (a.order[i] !== b.order[i]) return a.order[i] - b.order[i];
  return 0;
}

function selectRelease(releases, current, channel) {
  const local = version(current);
  if (!local || !channels.includes(channel) || !Array.isArray(releases)) throw new Error('Некорректный канал или номер версии');
  return releases.flatMap((release) => {
    const candidate = typeof release.tag_name === 'string' && release.tag_name.startsWith('v') && version(release.tag_name.slice(1));
    if (!candidate || release.draft || Boolean(release.prerelease) !== (candidate.channel !== 'stable') ||
        channels.indexOf(candidate.channel) > channels.indexOf(channel) || compare(candidate, local) <= 0) return [];
    const assets = Array.isArray(release.assets) ? release.assets.filter(({ name }) => name === assetName) : [];
    if (assets.length !== 1) return [];
    const asset = assets[0];
    const url = 'https://github.com/' + repository + '/releases/download/' + release.tag_name + '/' + assetName;
    if (asset.browser_download_url !== url || !/^sha256:[a-f0-9]{64}$/i.test(asset.digest) ||
        !Number.isInteger(asset.size) || asset.size < 1 || asset.size > maxAsset) return [];
    return [{ ...candidate, url, size: asset.size, sha256: asset.digest.slice(7).toLowerCase(),
      publishedAt: typeof release.published_at === 'string' ? release.published_at : '',
      notes: typeof release.body === 'string' ? release.body.slice(0, 10000) : '' }];
  }).sort((a, b) => compare(b, a))[0] || null;
}

async function download(candidate, onProgress, request = fetch) {
  const signal = AbortSignal.timeout(120000);
  let url = new URL(candidate.url);
  for (let redirects = 0; redirects < 5; redirects++) {
    if (!origins.has(url.origin) || url.username || url.password) throw new Error('Недоверенный адрес скачивания');
    const response = await request(url, { redirect: 'manual', signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error('Ссылка на пакет недоступна');
      url = new URL(location, url);
      continue;
    }
    if (!response.ok || !response.body) throw new Error('Скачивание не удалось: HTTP ' + response.status);
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > candidate.size || size > maxAsset) throw new Error('Размер пакета не совпадает');
      chunks.push(chunk);
      onProgress(Math.floor(size / candidate.size * 100));
    }
    const bytes = Buffer.concat(chunks);
    if (size !== candidate.size || createHash('sha256').update(bytes).digest('hex') !== candidate.sha256) {
      throw new Error('Контрольная сумма SHA-256 пакета не совпадает');
    }
    return bytes;
  }
  throw new Error('Слишком много перенаправлений при скачивании');
}

function createUpdates({ root, current, emit, applyWhenIdle, executable, sqliteFile }) {
  const home = path.join(path.dirname(root), 'app-updates');
  const runtime = path.join(root, 'runtime', 'node', 'node.exe');
  const available = isManagedInstall(root) && fs.existsSync(runtime);
  const history = () => {
    try {
      const entries = JSON.parse(fs.readFileSync(path.join(home, 'history.json'), 'utf8'));
      return Array.isArray(entries) ? entries : [];
    }
    catch { return []; }
  };
  let candidate, staged, state = 'idle', progress = 0, error, active = false;
  const snapshot = () => ({ ok: true, current, supported: !!available, candidate, state, progress, error, history: available ? history() : [],
    canRollback: !!available && fs.existsSync(path.join(home, 'previous', 'package.json')) });
  const publish = () => emit(snapshot());
  async function check(channel) {
    if (active) return snapshot();
    active = true;
    try {
      candidate = null;
      state = 'checking';
      error = null;
      publish();
      const response = await fetch('https://api.github.com/repos/' + repository + '/releases?per_page=100',
        { headers: { Accept: 'application/vnd.github+json' }, redirect: 'error', signal: AbortSignal.timeout(12000) });
      if (!response.ok) throw new Error('GitHub недоступен: HTTP ' + response.status);
      candidate = selectRelease(await response.json(), current, channel);
      if (staged && (staged.version !== candidate?.value || staged.sha !== candidate?.sha256)) {
        fs.rmSync(staged.directory, { force: true, recursive: true });
        staged = null;
      }
      state = candidate ? staged ? 'downloaded' : 'available' : 'current';
    } catch (failure) { state = 'error'; error = failure.message; }
    finally { active = false; publish(); }
    return snapshot();
  }
  async function start(rollback = false, defer = false, downloadOnly = false) {
    if (!available || active || (!rollback && !candidate)) return { ...snapshot(), ok: false, error: 'Действие обновления недоступно' };
    active = true;
    error = null;
    const reuse = !rollback && staged?.version === candidate?.value && staged?.sha === candidate?.sha256;
    const directory = reuse ? staged.directory : path.join(home, 'stage-' + randomUUID());
    try {
      fs.mkdirSync(home, { recursive: true });
      if (path.relative(home, fs.realpathSync.native(home)) !== '') throw new Error('Недопустимая папка обновления');
      if (reuse) fs.rmSync(directory, { recursive: true, force: true });
      fs.mkdirSync(directory);
      if (rollback) {
        fs.cpSync(path.join(home, 'previous'), directory, { recursive: true });
      } else {
        const disk = fs.statfsSync(home);
        if (disk.bavail * disk.bsize < maxDecoded * 2) throw new Error('Недостаточно места для обновления');
        state = 'downloading';
        progress = 0;
        publish();
        const bytes = reuse ? staged.bytes : await download(candidate, (value) => { if (progress !== value) { progress = value; publish(); } });
        if (downloadOnly) staged = { directory, version: candidate.value, sha: candidate.sha256, bytes };
        unpack(bytes, directory);
        const installed = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
        if (installed.version !== candidate.value) throw new Error('Версия пакета не соответствует релизу');
      }
      if (!lockMatches(root, directory)) throw new Error('Для этой версии требуется установщик с новыми зависимостями');
      if (downloadOnly) {
        state = 'downloaded';
        publish();
        return snapshot();
      }
      state = 'waiting';
      publish();
      await applyWhenIdle(async (gateFile) => {
        const worker = path.join(home, 'update-worker.js');
        fs.copyFileSync(path.join(root, 'installer', 'update-worker.js'), worker);
        const pending = path.join(home, 'launch.json');
        fs.writeFileSync(pending, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx' });
        try {
          const child = spawn(runtime, [worker, 'apply', root, directory, executable, String(process.pid), sqliteFile, gateFile],
            { detached: true, stdio: 'ignore', windowsHide: true });
          await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
          child.unref();
        } catch (error) {
          fs.rmSync(pending, { force: true });
          throw error;
        }
        state = 'installing';
        publish();
      }, defer);
      return snapshot();
    } catch (failure) {
      fs.rmSync(directory, { recursive: true, force: true });
      if (staged?.directory === directory) staged = null;
      state = 'error';
      error = failure.message;
      publish();
      return { ...snapshot(), ok: false };
    } finally { active = false; }
  }
  return { snapshot, check, start };
}

function lockMatches(root, stage) {
  const load = (dir) => {
    const lock = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
    delete lock.version;
    if (lock.packages?.['']) delete lock.packages[''].version;
    return lock;
  };
  return require('node:util').isDeepStrictEqual(load(root), load(stage));
}

module.exports = { selectRelease, download, createUpdates, lockMatches };
