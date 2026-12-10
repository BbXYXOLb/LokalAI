'use strict';

const path = require('node:path');
const { legacyAllowed } = require('./engine-credentials');
const types = ['wsl', 'native-llama', 'native-ollama', 'docker-ollama', 'external'];
const quote = (value) => "'" + String(value).replaceAll("'", "'\\''") + "'";

function validate(input) {
  if (!input || !types.includes(input.type) || typeof input.name !== 'string' || !input.name.trim() || input.name.length > 100) {
    throw new Error('Проверьте название и тип профиля');
  }
  const clean = { name: input.name.trim(), type: input.type };
  const host = input.host || '127.0.0.1';
  if (typeof host !== 'string') throw new Error('Некорректный адрес API');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,251}$/.test(host) ||
      (input.type !== 'external' && !['127.0.0.1', 'localhost'].includes(host))) throw new Error('Некорректный адрес API');
  if (input.keyRef != null && !['', 'none', 'legacy', 'profile'].includes(input.keyRef)) throw new Error('Некорректный источник ключа');
  if (input.keyRef === 'profile' && input.type === 'external' && !['127.0.0.1', 'localhost'].includes(host)) {
    throw new Error('Ключ профиля доступен только на localhost: этот движок использует HTTP');
  }
  if (input.keyRef === 'legacy' && input.type === 'external' && !['127.0.0.1', 'localhost'].includes(host)) {
    throw new Error('Ссылка на локальный API-ключ доступна только для localhost');
  }
  const port = input.port ?? (input.type.includes('ollama') ? 11434 : 8003);
  const timeout = input.readyTimeoutSec ?? 300;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(timeout) || timeout < 5 || timeout > 1800) {
    throw new Error('Некорректный порт или тайм-аут');
  }
  const values = input.args ?? [];
  if (!Array.isArray(values) || values.length > 80 || values.some((value) => typeof value !== 'string' || value.length > 2048 || value.includes('\0'))) {
    throw new Error('Аргументы запуска задаются массивом строк');
  }
  const env = input.env ?? {};
  if (!env || typeof env !== 'object' || Array.isArray(env) || Object.entries(env).some(([name, value]) =>
    !/^[A-Z_][A-Z_0-9]{0,63}$/.test(name) || /(?:TOKEN|SECRET|PASSWORD|API_?KEY|^LOKALAI_)/i.test(name) ||
    typeof value !== 'string' || value.length > 2048 || value.includes('\0'))) throw new Error('Некорректная переменная окружения или секрет в профиле');
  for (const field of ['executable', 'model', 'distro', 'cwd', 'modelId', 'container', 'dockerContext']) {
    const value = input[field] ?? '';
    if (typeof value !== 'string' || value.length > 1024 || /[\0\r\n]/.test(value)) throw new Error('Некорректное поле ' + field);
    clean[field] = value;
  }
  if (input.type === 'wsl' && (!clean.distro || !path.posix.isAbsolute(clean.executable) ||
      (clean.cwd && !path.posix.isAbsolute(clean.cwd)))) throw new Error('Укажите дистрибутив и абсолютный Linux-путь к скрипту');
  if (input.type.startsWith('native-') && (!path.isAbsolute(clean.executable) || (process.platform === 'win32' && !/\.exe$/i.test(clean.executable)) || (clean.cwd && !path.isAbsolute(clean.cwd)))) {
    throw new Error('Укажите абсолютный путь к локальному исполняемому файлу');
  }
  if (input.contextSize != null && (!Number.isSafeInteger(input.contextSize) || input.contextSize < 256 || input.contextSize > 1048576)) throw new Error('Некорректный контекст');
  return { ...clean, host, port, args: values.slice(), env: Object.fromEntries(Object.entries(env)), readyTimeoutSec: timeout,
    contextSize: input.contextSize ?? null, autoStart: input.autoStart === true, keyRef: input.keyRef || '' };
}

function effective(profile, legacy) {
  const ollama = profile.type.endsWith('ollama');
  return { ...legacy, localGguf: null, profile, external: profile.type === 'external',
    backend: ollama ? 'ollama' : 'llama', host: profile.host, port: profile.port, modelId: profile.modelId,
    distro: profile.distro, apiKey: legacyAllowed(profile) ? legacy.apiKey : '',
    container: profile.container || (profile.type === 'docker-ollama' ? 'lokalai-ollama' : null),
    dockerContext: profile.dockerContext || (profile.type === 'docker-ollama' && process.platform === 'win32' ? 'desktop-linux' : undefined),
    readyTimeoutSec: profile.readyTimeoutSec, contextSize: profile.contextSize ?? legacy.contextSize, autoStart: profile.autoStart };
}

function wslCommand(profile, legacy, token, pidFile) {
  const script = profile?.executable || legacy.launchScript;
  if (!script) throw new Error('Не задан пользовательский скрипт запуска WSL');
  const env = profile ? { ...profile.env } : Object.fromEntries(Object.entries({
    PI2_LLAMA_SERVER_BIN: legacy.serverBin, PI2_LLAMA_MODEL: legacy.model, PI2_DRAFT_VOCAB: legacy.draftVocab,
    PI2_CTX: legacy.forceContext ? String(legacy.contextSize) : undefined,
  }).filter(([, value]) => value != null));
  if (profile?.model && !Object.hasOwn(env, 'PI2_LLAMA_MODEL')) env.PI2_LLAMA_MODEL = profile.model;
  const runner = [
    'umask 077',
    'test -r "$2" || { echo "WSL launcher is not readable" >&2; exit 1; }',
    'mkdir -m 700 -- "${1%/*}" || { echo "Cannot create WSL lease directory" >&2; exit 1; }',
    'printf "%s\\n" "$$" > "$1" || { echo "Cannot write WSL lease PID" >&2; exit 1; }',
    'shift',
    'if test -x "$1"; then exec "$@"; else exec bash -- "$@"; fi',
  ].join('\n');
  return ['env', ...Object.entries({ ...env, LOKALAI_ENGINE_LEASE: token }).map(([name, value]) => name + '=' + value),
    'setsid', '--wait', 'bash', '-c', runner, 'lokalai-wsl', pidFile, script, ...(profile?.args || [])];
}

function wslLaunch(profile, legacy, token, pidFile) {
  return [profile?.cwd ? 'cd -- ' + quote(profile.cwd) + ' || exit 1' : '',
    'exec ' + wslCommand(profile, legacy, token, pidFile).map(quote).join(' ')].filter(Boolean).join('\n');
}

function wslLaunchArgs(profile, legacy, token, pidFile) {
  return ['-d', profile.distro, '--cd', profile.cwd || '~', '--exec', ...wslCommand(profile, legacy, token, pidFile)];
}

function wslProbe(token, pidFile) {
  return [
    'pid=$(cat -- ' + quote(pidFile) + ' 2>/dev/null) || exit 3',
    'case "$pid" in ""|*[!0-9]*) exit 3 ;; esac',
    'test "$pid" -gt 1 || exit 3',
    'grep -Fzx -- ' + quote('LOKALAI_ENGINE_LEASE=' + token) + ' "/proc/$pid/environ" >/dev/null 2>&1 || exit 3',
  ].join('\n');
}

function wslStop(token, pidFile) {
  return wslProbe(token, pidFile) + '\nkill -TERM -- "-$pid" || exit 1\nrm -f -- ' + quote(pidFile);
}

module.exports = { validate, effective, wslLaunch, wslLaunchArgs, wslProbe, wslStop, quote };
