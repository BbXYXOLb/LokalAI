'use strict';

const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const pipe = "\\\\.\\pipe\\dockerDesktopLinuxEngine";

function request(method, route, data) {
  return new Promise((resolve, reject) => {
    const body = data === undefined ? null : JSON.stringify(data);
    const req = http.request({
      socketPath: pipe,
      path: route,
      method,
      signal: AbortSignal.timeout(60000),
      headers: body === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      res.setEncoding('utf8');
      let text = '';
      res.on('data', (chunk) => {
        text += chunk;
        if (text.length > 1024 * 1024) req.destroy(new Error('Ответ Docker слишком большой'));
      });
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error('Docker HTTP ' + res.statusCode));
        try { resolve(text ? JSON.parse(text) : null); } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function replace({ name, port, api = request, pull, ready, models }) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(name)) throw new Error('Некорректное имя контейнера Ollama');
  const current = await api('GET', '/containers/' + name + '/json');
  const host = current.HostConfig;
  if (current.Config?.Labels?.['app.lokalai.managed'] !== 'ollama' || !current.State?.Running ||
      !/^[a-f0-9]{64}$/.test(current.Id || '') || !['bridge', 'default'].includes(host?.NetworkMode) || host.AutoRemove) {
    throw new Error('Запустите управляемый контейнер LokalAI со стандартной сетью Docker');
  }
  const mounting = current.Mounts?.find((mount) => mount.Destination === '/root/.ollama' && mount.Type === 'volume' && mount.Name);
  const configuredVolume = mounting && (host.Mounts?.some((mount) =>
    mount.Type === 'volume' && mount.Source === mounting.Name && mount.Target === mounting.Destination) ||
    host.Binds?.some((bind) => bind === mounting.Name + ':' + mounting.Destination ||
      bind.startsWith(mounting.Name + ':' + mounting.Destination + ':')));
  const bindings = host.PortBindings?.['11434/tcp'];
  if (!configuredVolume || !bindings?.some(({ HostIp, HostPort }) => HostIp === '127.0.0.1' && HostPort === String(port))) {
    throw new Error('Не удалось подтвердить том моделей и локальный порт контейнера');
  }
  const names = await models();
  const image = await pull();
  if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Не удалось проверить образ Ollama');
  if (image === current.Image) return 'current';
  const suffix = randomUUID().slice(0, 8);
  const oldName = name + '-backup-' + suffix;
  const tempName = name + '-next-' + suffix;
  const old = '/containers/' + current.Id;
  const make = await api('POST', '/containers/create?name=' + tempName, { ...current.Config, Image: image, HostConfig: host });
  if (!/^[a-f0-9]{64}$/.test(make?.Id || '')) throw new Error('Docker не вернул идентификатор нового контейнера');
  const next = '/containers/' + make.Id;
  let renamed = false, stopped = false;
  try {
    await api('POST', old + '/stop?t=15');
    stopped = true;
    await api('POST', old + '/rename?name=' + oldName);
    renamed = true;
    await api('POST', next + '/rename?name=' + name);
    await api('POST', next + '/start');
    if (!await ready(names)) throw new Error('Новая Ollama не подтвердила доступ к моделям');
    await api('POST', old + '/update', { RestartPolicy: { Name: 'no' } });
    return 'updated';
  } catch (error) {
    const failures = [];
    async function attempt(method, route) {
      try { await api(method, route); } catch (failure) { failures.push(failure); }
    }
    await attempt('DELETE', next + '?force=true');
    if (renamed) await attempt('POST', old + '/rename?name=' + name);
    if (stopped) await attempt('POST', old + '/start');
    if (failures.length) throw new Error('Не удалось полностью восстановить контейнер. Проверьте Docker Desktop. Резервный контейнер: ' + oldName);
    throw new Error(error.message + '. Прежний контейнер восстановлен.');
  }
}

async function waitReady(models, getModels) {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const current = await getModels();
      if (models.every((name) => current.includes(name))) return true;
    } catch { /* The new Ollama process is still starting. */ }
    if (attempt < 19) await delay(2000);
  }
  return false;
}

module.exports = { pipe, replace, waitReady };
