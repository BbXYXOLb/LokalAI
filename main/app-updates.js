'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { isManagedInstall } = require('../core/config');
const { maxAsset, maxDecoded, unpack } = require('../core/update-package');

const migration = require('./git-migration-worker');
const migrationMarker = 'LokalAI-Git-Migration-v1.json';
const installerName = 'LokalAI-Setup-win-x64.exe';
const maxInstaller = 32 * 1024 * 1024;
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

function trustedAsset(release, name, limit) {
  const matches = Array.isArray(release.assets) ? release.assets.filter((asset) => asset?.name === name) : [];
  if (matches.length !== 1) return null;
  const asset = matches[0];
  const url = 'https://github.com/' + repository + '/releases/download/' + release.tag_name + '/' + name;
  if (asset.browser_download_url !== url || !/^sha256:[a-f0-9]{64}$/i.test(asset.digest) ||
      !Number.isInteger(asset.size) || asset.size < 1 || asset.size > limit) return null;
  return { url, size: asset.size, sha256: asset.digest.slice(7).toLowerCase() };
}

function discover(releases, current, channel, forMigration = false) {
  const local = version(current);
  if (!local || !channels.includes(channel) || !Array.isArray(releases)) throw new Error('Некорректный канал или номер версии');
  const matches = [];
  for (const release of releases) {
    const item = typeof release?.tag_name === 'string' && release.tag_name.startsWith('v') && version(release.tag_name.slice(1));
    if (!item || release.draft || Boolean(release.prerelease) !== (item.channel !== 'stable')) continue;
    if (item.channel !== channel && !(channel === 'rc' && item.channel === 'stable')) continue;
    if (!trustedAsset(release, assetName, maxAsset) && !trustedAsset(release, installerName, maxInstaller)) continue;
    matches.push({ item, release });
  }
  if (!matches.length) return { latest: null, candidate: null };
  const { item, release } = matches.sort((a, b) => compare(b.item, a.item))[0];
  const installer = trustedAsset(release, installerName, maxInstaller);
  const latest = { ...item, installer, size: trustedAsset(release, assetName, maxAsset)?.size, publishedAt: release.published_at || '',
    notes: typeof release.body === 'string' ? release.body.slice(0, 10000) : '' };
  const switchChannel = channel === 'nightly' && local.channel !== channel &&
    item.order.slice(0, 3).every((part, i) => part === local.order[i]);
  if (!switchChannel && compare(item, local) < (forMigration ? 0 : 1)) return { latest, candidate: null };
  const update = trustedAsset(release, assetName, maxAsset);
  const marker = forMigration && trustedAsset(release, migrationMarker, 4096);
  if (!update || (forMigration && (!installer || !marker))) {
    return { latest, candidate: null, error: 'В релизе отсутствует корректный пакет или его метаданные SHA-256' };
  }
  return { latest, candidate: { ...latest, ...update, ...(forMigration ? { marker } : {}) } };
}

function selectRelease(...args) {
  return discover(...args).candidate;
}

async function fetchReleases() {
  const releases = [];
  for (let page = 1; ; page++) {
    const response = await fetch('https://api.github.com/repos/' + repository + '/releases?per_page=100&page=' + page,
      { headers: { Accept: 'application/vnd.github+json' }, redirect: 'error', signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error('GitHub недоступен: HTTP ' + response.status);
    const batch = await response.json();
    if (!Array.isArray(batch)) throw new Error('Некорректный список релизов GitHub');
    releases.push(...batch);
    if (!response.headers.get('link')?.includes('rel="next"')) return releases;
  }
}

function describeFailure(failure) {
  if (failure.name === 'TimeoutError') return 'Истекло время ожидания GitHub. Повторите попытку.';
  if (failure.cause?.code || ['terminated', 'fetch failed'].includes(failure.message)) {
    return 'Ошибка соединения с GitHub (' + (failure.cause?.code || failure.message) + '). Повторите попытку.';
  }
  return failure.message;
}

async function download(candidate, onProgress, request = fetch, limit = maxAsset) {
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
      if (size > candidate.size || size > limit) throw new Error('Размер пакета не совпадает');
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
  const sourceGit = process.platform === 'win32' && !available && fs.existsSync(path.join(root, '.git'));
  let migrationBase;
  if (sourceGit) {
    try { migrationBase = migration.home(); } catch { /* Missing a supported LocalAppData directory. */ }
  }
  const eligible = !!migrationBase && !fs.existsSync(path.join(migrationBase, 'app'));
  const history = () => {
    try {
      const entries = JSON.parse(fs.readFileSync(path.join(home, 'history.json'), 'utf8'));
      return Array.isArray(entries) ? entries : [];
    }
    catch { return []; }
  };
  let latest, candidate, staged, state = 'idle', progress = 0, error, active = false;
  const snapshot = () => ({ ok: true, current, supported: !!available, migration: eligible, latest, candidate, state, progress, error: error ?? (migrationBase ? migration.lastResult(migrationBase, root)?.error : undefined), history: available ? history() : [],
    canRollback: !!available && fs.existsSync(path.join(home, 'previous', 'package.json')) });
  const publish = () => emit(snapshot());
  async function check(channel) {
    if (active) return snapshot();
    active = true;
    try {
      if (latest?.channel !== channel) latest = null;
      candidate = null;
      state = 'checking';
      error = null;
      publish();
      ({ latest, candidate, error } = discover(await fetchReleases(), current, channel, eligible));
      if (error) throw new Error(error);
      if (staged && (staged.version !== candidate?.value || staged.sha !== candidate?.sha256)) {
        fs.rmSync(staged.directory, { force: true, recursive: true });
        staged = null;
      }
      state = candidate ? staged ? 'downloaded' : 'available' : 'current';
    } catch (failure) { state = 'error'; error = describeFailure(failure); }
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
      let bytes;
      if (rollback) {
        fs.cpSync(path.join(home, 'previous'), directory, { recursive: true });
      } else {
        const disk = fs.statfsSync(home);
        if (disk.bavail * disk.bsize < maxDecoded * 2) throw new Error('Недостаточно места для обновления');
        state = 'downloading';
        progress = 0;
        publish();
        bytes = reuse ? staged.bytes : await download(candidate, (value) => { if (progress !== value) { progress = value; publish(); } });
        progress = 100;
        unpack(bytes, directory);
        const installed = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
        if (installed.version !== candidate.value) throw new Error('Версия пакета не соответствует релизу');
      }
      if (!lockMatches(root, directory)) throw new Error('Для этой версии требуется установщик с новыми зависимостями');
      if (downloadOnly) {
        staged = { directory, version: candidate.value, sha: candidate.sha256, bytes };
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
      if (reuse && state === 'waiting') {
        state = 'downloaded';
        error = describeFailure(failure);
        publish();
        return { ...snapshot(), ok: false };
      }
      fs.rmSync(directory, { recursive: true, force: true });
      if (staged?.directory === directory) staged = null;
      state = 'error';
      error = describeFailure(failure);
      publish();
      return { ...snapshot(), ok: false };
    } finally { active = false; }
  }
  async function migrateInstall() {
    if (!eligible || active || !candidate?.installer || !candidate?.marker) {
      return { ...snapshot(), ok: false, error: 'Действие миграции недоступно' };
    }
    active = true;
    error = null;
    const id = randomUUID();
    let transaction;
    try {
      transaction = migration.prepareFolder(migrationBase, id);
      state = 'downloading';
      progress = 0;
      publish();
      const manifest = JSON.parse((await download(candidate.marker, () => {}, fetch, 4096)).toString('utf8').replace(/^\uFEFF/, ''));
      if (manifest.format !== 1 || manifest.version !== candidate.value || !/^[a-f0-9]{40}$/.test(manifest.gitSha)) {
        throw new Error('В релизе отсутствует корректный манифест миграции');
      }
      const installer = path.join(transaction, installerName);
      const bytes = await download(candidate.installer, (value) => { if (progress !== value) { progress = value; publish(); } }, fetch, maxInstaller);
      fs.writeFileSync(installer, bytes, { flag: 'wx' });
      state = 'preparing';
      publish();
      await new Promise((resolve, reject) => {
        execFile(installer, ['/S', '/LOKALAIMIGRATION'], {
          cwd: transaction, env: { ...process.env, LOKALAI_MIGRATION_ID: id }, windowsHide: true, timeout: 20 * 60 * 1000,
        }, (failure) => failure ? reject(new Error('Установщик завершился с кодом ' + (failure.code ?? 'запуска'))) : resolve());
      });
      const prepared = path.join(transaction, 'prepared');
      if (!fs.existsSync(path.join(prepared, 'runtime', 'node', 'node.exe')) ||
          !fs.existsSync(path.join(prepared, 'node_modules', 'electron', 'dist', 'electron.exe'))) {
        throw new Error('Установщик не подготовил управляемую копию');
      }
      state = 'waiting';
      publish();
      await applyWhenIdle(async () => {
        const worker = path.join(root, 'main', 'git-migration-worker.js');
        const runtime = path.join(prepared, 'runtime', 'node', 'node.exe');
        // The worker stays outside the tree it will rename.
        const workerRuntime = path.join(transaction, 'migration-node.exe');
        fs.copyFileSync(runtime, workerRuntime, fs.constants.COPYFILE_EXCL);
        const child = spawn(workerRuntime, [worker, root, id, String(process.pid), executable, candidate.value],
          { cwd: transaction, detached: true, stdio: 'ignore', windowsHide: true });
        await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
        child.unref();
        state = 'installing';
        publish();
      }, false, true);
      return snapshot();
    } catch (failure) {
      if (transaction) { try { fs.rmSync(transaction, { recursive: true, force: true }); } catch { /* Preserve setup failure. */ } }
      state = 'error';
      error = describeFailure(failure);
      publish();
      return { ...snapshot(), ok: false };
    } finally { active = false; }
  }
  return { snapshot, check, start, migrateInstall };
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
