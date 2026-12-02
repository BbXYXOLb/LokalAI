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
  return model;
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

module.exports = { enabled, tags, modelList, docker, huggingFaceModel, libraryModel, pull, pullHuggingFace, removeModel };
