'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { httpJson } = require('./net');
const run = promisify(execFile);
const path = require('node:path');

function enabled(config) { return config.backend === 'ollama'; }
function base(config) { return 'http://' + config.host + ':' + config.port; }

async function modelList(config) {
  const response = await httpJson('GET', base(config) + '/api/tags', { timeoutMs: 4000 });
  if (response.status !== 200 || !Array.isArray(response.data?.models)) throw new Error('Ollama недоступна');
  return response.data.models.flatMap((item) => {
    const name = item?.name || item?.model;
    return typeof name === 'string' ? [{ name, bytes: Number.isSafeInteger(item.size) && item.size > 0 ? item.size : null,
      quantization: typeof item.details?.quantization_level === 'string' ? item.details.quantization_level : null }] : [];
  });
}

async function tags(config) { return (await modelList(config)).map(({ name }) => name); }

const capabilityCache = new Map();
const capabilityKeys = ['tools', 'thinking', 'vision'];
const capabilityId = (config, model) => base(config) + '/' + model;

function capabilities(config, model = config.modelId) {
  if (!model) return Promise.resolve(null);
  const key = capabilityId(config, model);
  const cached = capabilityCache.get(key);
  if (cached?.expires > Date.now()) return cached.value;
  const entry = { expires: Date.now() + 30000 };
  entry.value = httpJson('POST', base(config) + '/api/show', { body: { model }, timeoutMs: 3500 })
    .then(({ status, data }) => {
      if (status !== 200 || !Array.isArray(data?.capabilities)) return null;
      entry.expires = Date.now() + 300000;
      const result = Object.fromEntries(capabilityKeys.map((name) => [name, data.capabilities.includes(name)]));
      const template = typeof data.template === 'string' && data.template.trim();
      const embedded = data.model_info?.['tokenizer.chat_template'];
      result.template = {
        available: Boolean(template),
        embedded: typeof embedded === 'string' && embedded.length > 0,
        toolMarkers: Boolean(template && /\.Tools\b|\.ToolCalls\b|\btools\b|tool_call/i.test(template)),
      };
      return result;
    }).catch(() => null);
  if (capabilityCache.size >= 256) capabilityCache.delete(capabilityCache.keys().next().value);
  capabilityCache.set(key, entry);
  return entry.value;
}

function rejectCapability(config, model, name, previous) {
  capabilityCache.set(capabilityId(config, model), { expires: Date.now() + 300000, value: Promise.resolve({
    ...previous, [name]: false,
  }) });
}

function invalidateCapabilities(config, model) { capabilityCache.delete(capabilityId(config, model)); }

async function describeModels(config) {
  const models = await modelList(config);
  for (let index = 0; index < models.length; index += 6) {
    await Promise.all(models.slice(index, index + 6).map(async (model) => {
      model.capabilities = await capabilities(config, model.name);
    }));
  }
  return models;
}

function libraryModel(input) {
  if (typeof input !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}(?::[A-Za-z0-9][A-Za-z0-9._-]{0,100})?$/.test(input.trim())) {
    throw new Error('Укажите имя и тег из Ollama Library, например qwen2.5:3b');
  }
  return input.trim();
}

async function removeModel(config, model) {
  const response = await fetch(base(config) + '/api/delete', {
    method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model }),
  });
  if (!response.ok) throw new Error('Ollama не удалила модель: HTTP ' + response.status);
}

function huggingFaceModel(value) {
  const input = typeof value === 'string' ? value.trim() : '';
  let url;
  try { url = new URL(input); } catch { throw new Error('Вставьте HTTPS-ссылку Hugging Face'); }
  if (input.length > 2048 || url.protocol !== 'https:' || !['huggingface.co', 'hf.co'].includes(url.host) ||
      url.username || url.password) throw new Error('Вставьте HTTPS-ссылку Hugging Face');
  const parts = url.pathname.replace(/\/$/, '').slice(1).split('/').map(decodeURIComponent);
  const [owner, repo, method, revision, file] = parts;
  const slug = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
  if (!slug.test(owner || '') || !slug.test(repo || '')) throw new Error('Ссылка должна содержать автора и репозиторий GGUF');
  const prefix = 'hf.co/' + owner + '/' + repo;
  if (parts.length === 2 || (parts.length === 4 && method === 'tree' && revision === 'main')) return prefix;
  if (parts.length === 5 && ['blob', 'resolve'].includes(method) && revision === 'main' &&
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,180}\.gguf$/i.test(file)) return prefix + ':' + file;
  throw new Error('Поддерживаются ссылка на репозиторий или GGUF-файл в корне ветки main');
}

async function pullHuggingFace(config, link, options) {
  return pull(config, huggingFaceModel(link), options);
}

async function pull(config, model, { signal, onProgress = () => {} } = {}) {
  const response = await fetch(base(config) + '/api/pull', {
    method: 'POST', redirect: 'error', signal, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, stream: true }),
  });
  const decoder = new TextDecoder();
  let pending = '';
  let success = false;
  function line(value) {
    if (!value.trim()) return;
    const item = JSON.parse(value);
    if (typeof item.error === 'string') throw new Error(item.error.slice(0, 500));
    if (item.status === 'success') success = true;
    if (typeof item.status === 'string') onProgress({
      status: item.status.slice(0, 120),
      percent: item.total > 0 && Number.isFinite(item.completed) ? Math.min(100, Math.round(item.completed / item.total * 100)) : null,
    });
  }
  if (!response.body) throw new Error('Ollama не вернула ответ');
  for await (const chunk of response.body) {
    pending += decoder.decode(chunk, { stream: true });
    if (pending.length > 256 * 1024) throw new Error('Слишком длинный ответ Ollama');
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const entry of lines) line(entry);
  }
  line(pending + decoder.decode());
  if (!response.ok || !success) throw new Error('Ollama не завершила загрузку (HTTP ' + response.status + ')');
  invalidateCapabilities(config, model);
  return model;
}

function canUpdateNative(config) {
  return process.platform === 'win32' && enabled(config) && !config.container && !config.dockerExecutable &&
    !config.dockerContext && ['localhost', '127.0.0.1'].includes(config.host) && !!process.env.LOCALAPPDATA;
}

function canUpdateDocker(config) {
  return process.platform === 'win32' && enabled(config) && config.dockerContext === 'desktop-linux' &&
    ['localhost', '127.0.0.1'].includes(config.host) && !!process.env.ProgramFiles &&
    /^lokalai-ollama$/.test(config.container || '');
}

async function updateDocker(config) {
  if (!canUpdateDocker(config)) throw new Error('Управляемый Docker Desktop недоступен для обновления');
  const executable = path.join(process.env.ProgramW6432 || process.env.ProgramFiles, 'Docker', 'Docker', 'resources', 'bin', 'docker.exe');
  const image = 'ollama/ollama:latest';
  const updater = require('./ollama-docker-update');
  const exec = (command, timeout) => run(executable, ['--host', 'npipe:////./pipe/dockerDesktopLinuxEngine', ...command],
    { timeout, maxBuffer: 1024 * 1024, windowsHide: true });
  const result = await updater.replace({
    name: config.container, port: config.port,
    models: () => tags(config),
    ready: (models) => updater.waitReady(models, () => tags(config)),
    pull: async () => {
      await exec(['pull', image], 15 * 60 * 1000);
      return (await exec(['image', 'inspect', '--format', '{{.Id}}', image], 15000)).stdout.trim();
    },
  });
  capabilityCache.clear();
  return result;
}

async function updateNative(config) {
  if (!canUpdateNative(config)) throw new Error('Нативная Ollama недоступна для обновления');
  const executable = path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'winget.exe');
  const args = ['upgrade', '--id', 'Ollama.Ollama', '--exact', '--source', 'winget', '--accept-source-agreements', '--accept-package-agreements'];
  try { await run(executable, args, { timeout: 15 * 60 * 1000, windowsHide: true, maxBuffer: 1024 * 1024 }); }
  catch (error) {
    if (typeof error.code === 'number' && error.code >>> 0 === 0x8a15002b) return;
    throw new Error(error.code === 'ENOENT' ? 'Установите «Установщик приложений» Microsoft (WinGet)' :
      'WinGet не завершил обновление Ollama. Проверьте согласие Windows и работу WinGet.');
  }
  capabilityCache.clear();
}

async function docker(config, action) {
  const name = config.container || 'lokalai-ollama';
  const executable = config.dockerExecutable || 'docker';
  if (!/^[a-z0-9][a-z0-9_.-]*$/i.test(name)) throw new Error('Некорректное имя контейнера Ollama');
  const options = config.dockerContext ? ['--context', config.dockerContext] : [];
  const env = { ...process.env };
  if (path.isAbsolute(executable)) {
    const key = Object.keys(env).find((name) => name.toLowerCase() === 'path') || 'PATH';
    env[key] = [path.dirname(executable), env[key]].filter(Boolean).join(path.delimiter);
  }
  const inspect = await run(executable, [...options, 'inspect', '--type', 'container', '--format', '{{index .Config.Labels "app.lokalai.managed"}}', name], {
    env, windowsHide: true, timeout: 15000, maxBuffer: 65536,
  });
  if (inspect.stdout.trim() !== 'ollama') throw new Error('Контейнер не принадлежит LokalAI');
  await run(executable, [...options, action, name], { env, windowsHide: true, timeout: 45000, maxBuffer: 65536 });
}

module.exports = { enabled, tags, modelList, describeModels, canUpdateNative, canUpdateDocker, updateNative, updateDocker, capabilities, rejectCapability, invalidateCapabilities, docker, huggingFaceModel, libraryModel, pull, pullHuggingFace, removeModel };
