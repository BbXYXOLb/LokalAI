'use strict';

const { createHash } = require('node:crypto');
const config = require('./config');
const net = require('./net');
const credentials = require('./engine-credentials');

const code = 'ENGINE_AUTH_REQUIRED';
const denied = new Map();
const recent = new Map();

function trace(route, target, requestHeaders, status) {
  const label = route.split('?')[0];
  const key = target + ':' + label;
  recent.set(key, { route: label, target, authorization: typeof requestHeaders.Authorization === 'string', status, at: Date.now() });
}

function diagnostics() {
  const cfg = config.getConfig();
  const engine = credentials.resolve(cfg);
  return {
    managed: config.isManagedInstall(),
    mode: engine.profile?.type || engine.backend || 'llama',
    keyConfigured: Boolean(engine.apiKey),
    credentialSource: engine.profile?.keyRef || (engine.profile?.type === 'wsl' ? 'legacy' : 'engine'),
    authenticatedRequests: Array.from(recent.values()).sort((a, b) => b.at - a.at),
  };
}

function current() { return credentials.resolve(config.getConfig()); }

function endpoint(engine) {
  const host = engine.host.includes(':') && !engine.host.startsWith('[') ? '[' + engine.host + ']' : engine.host;
  return 'http://' + host + ':' + engine.port;
}

function identity(engine) {
  return createHash('sha256').update(JSON.stringify([engine.host, engine.port, engine.apiKey || ''])).digest('hex');
}

function authError(engine) {
  const message = engine.authError || (engine.apiKey
    ? 'HTTP 401: llama-server отклонил API-ключ. Проверьте ключ в настройках активного профиля.'
    : 'HTTP 401: llama-server требует API-ключ. Укажите его в настройках активного профиля.');
  return Object.assign(new Error(message), { code });
}

function rejectAuthorization(engine) {
  if (denied.size >= 32) denied.delete(denied.keys().next().value);
  const error = authError(engine);
  denied.set(identity(engine), error);
  return error;
}

function failure(engine) { return engine.authError ? authError(engine) : denied.get(identity(engine)); }

function headers(engine) {
  const error = failure(engine);
  if (error) throw error;
  return engine.apiKey ? { Authorization: 'Bearer ' + engine.apiKey } : {};
}

function retry(engine) { denied.delete(identity(engine)); }

async function get(engine, route, timeoutMs) {
  const requestHeaders = headers(engine);
  const result = await net.httpJson('GET', endpoint(engine) + route, { headers: requestHeaders, timeoutMs });
  trace(route, 'local-engine', requestHeaders, result.status);
  if (result.status === 401) throw rejectAuthorization(engine);
  return result;
}

module.exports = { current, endpoint, get, headers, code, retry, rejectAuthorization, failure, trace, diagnostics };
