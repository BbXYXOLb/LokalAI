'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { httpJson } = require('./net');
const run = promisify(execFile);
const path = require('node:path');

function enabled(config) { return config.backend === 'ollama'; }
function base(config) { return 'http://' + config.host + ':' + config.port; }

async function tags(config) {
  const response = await httpJson('GET', base(config) + '/api/tags', { timeoutMs: 4000 });
  if (response.status !== 200 || !Array.isArray(response.data?.models)) throw new Error('Ollama недоступна');
  return response.data.models.map((item) => item.name || item.model).filter((name) => typeof name === 'string');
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

module.exports = { enabled, tags, docker };
