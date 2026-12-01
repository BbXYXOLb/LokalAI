'use strict';

const fs = require('node:fs');
const https = require('node:https');
const { timingSafeEqual } = require('node:crypto');
const llm = require('./llm');
const { privateAddress, envName, secret, readLimited } = require('./model-network');

const route = '/v1/remote';
const generatePath = route + '/chat/completions';
const statusPath = route + '/status';
const deadlineMs = 180000;
const maxHistoryBytes = 96 * 1024;

function validateSettings(input) {
  if (input?.mode === 'off') return { mode: 'off' };
  if (input?.mode === 'host') {
    if (!privateAddress(input.host) || !Number.isInteger(input.port) || input.port < 1024 || input.port > 65535) {
      throw new Error('Для хоста укажите частный IPv4 и порт от 1024 до 65535');
    }
    return { mode: 'host', host: input.host, port: input.port, tokenEnv: envName(input.tokenEnv),
      certEnv: envName(input.certEnv), keyEnv: envName(input.keyEnv) };
  }
  if (input?.mode === 'client') {
    let url;
    try { url = new URL(input.url); } catch { throw new Error('Укажите HTTPS-адрес хоста'); }
    if (url.protocol !== 'https:' || !privateAddress(url.hostname) || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash) throw new Error('Укажите HTTPS-адрес с частным IPv4 и портом');
    return { mode: 'client', url: url.origin, tokenEnv: envName(input.tokenEnv), caEnv: input.caEnv ? envName(input.caEnv) : '' };
  }
  throw new Error('Выберите режим Remote control');
}

function clientProvider(settings) {
  return {
    url: settings.url + route,
    model: 'lan-chat',
    apiKey: secret(settings.tokenEnv, 32),
    ca: settings.caEnv ? fs.readFileSync(secret(settings.caEnv)) : undefined,
  };
}

function textMessages(messages) {
  const last = Array.isArray(messages) ? messages.at(-1) : null;
  if (!last || messages.length > 100 || last.role !== 'user' || typeof last.content !== 'string' || !last.content.trim()) {
    throw new Error('Нужен текстовый запрос пользователя и до 100 сообщений');
  }
  const clean = messages.map((message, index) => {
    const { role, content } = message || {};
    if (typeof content !== 'string' || !['user', 'assistant', 'system'].includes(role) ||
        (role === 'system' && index !== 0)) throw new Error('Remote control принимает только текстовые сообщения');
    return { role, content };
  });
  if (Buffer.byteLength(JSON.stringify(clean)) > maxHistoryBytes) throw new Error('История чата превышает 96 КиБ. Начните новый диалог');
  return clean;
}

function check(settings) {
  const target = clientProvider(settings);
  return new Promise((resolve, reject) => {
    const req = https.request(settings.url + statusPath, {
      ca: target.ca, headers: { Authorization: 'Bearer ' + target.apiKey }, signal: AbortSignal.timeout(8000),
    }, async (res) => {
      try {
        if (res.statusCode !== 200) {
          res.resume();
          throw new Error('Хост вернул HTTP ' + res.statusCode);
        }
        const result = JSON.parse(await readLimited(res));
        resolve(result?.ready === true);
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
    req.end();
  });
}

function startHost(settings, generate = llm.chatStream, ready = llm.health) {
  const expected = Buffer.from('Bearer ' + secret(settings.tokenEnv, 32));
  let busy = false;
  const server = https.createServer({
    cert: fs.readFileSync(secret(settings.certEnv)), key: fs.readFileSync(secret(settings.keyEnv)),
    requestTimeout: 15000, headersTimeout: 10000,
  }, async (req, res) => {
    const json = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    const isStatus = req.method === 'GET' && req.url === statusPath;
    const isChat = req.method === 'POST' && req.url === generatePath;
    if (!isStatus && !isChat) return json(404, {});
    const provided = Buffer.from(req.headers.authorization || '');
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return json(401, {});
    if (isStatus) {
      const available = await Promise.resolve().then(ready).catch(() => false);
      if (!res.destroyed) json(200, { ready: !!available });
      return;
    }
    if (busy) return json(429, {});
    busy = true;
    const ctrl = new AbortController();
    const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(deadlineMs)]);
    res.on('close', () => ctrl.abort());
    let sentBytes = 0;
    function frame(body) {
      if (signal.aborted || res.destroyed) return;
      const data = 'data: ' + JSON.stringify(body) + '\n\n';
      sentBytes += Buffer.byteLength(data);
      if (sentBytes > 2 * 1024 * 1024) {
        ctrl.abort();
        res.destroy();
        return;
      }
      if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      res.write(data);
    }
    try {
      let messages;
      let body;
      try {
        body = JSON.parse(await readLimited(req));
        if (body.stream !== true || body.tools !== undefined) throw new Error('Expected streaming text chat');
        messages = textMessages(body.messages);
      } catch {
        if (!res.destroyed) json(400, {});
        return;
      }
      const result = await generate(messages, {
        signal, timeoutMs: deadlineMs,
        maxTokens: Number.isInteger(body.max_tokens) ? Math.min(4096, Math.max(1, body.max_tokens)) : 2048,
        temperature: Number.isFinite(body.temperature) ? Math.min(1, Math.max(0, body.temperature)) : 0.7,
        onDelta: (content) => frame({ choices: [{ delta: { content } }] }),
        onReasoningDelta: (reasoning_content) => frame({ choices: [{ delta: { reasoning_content } }] }),
      });
      if (res.destroyed) return;
      if (signal.aborted || result.aborted) throw new Error('Generation cancelled');
      frame({ choices: result.finishReason ? [{ delta: {}, finish_reason: result.finishReason }] : [], usage: result.usage, timings: result.serverTimings });
      res.end('data: [DONE]\n\n');
    } catch {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else json(502, {});
    } finally {
      busy = false;
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(settings.port, settings.host, () => {
      server.removeListener('error', reject);
      resolve(server);
    });
  });
}

module.exports = { validateSettings, clientProvider, textMessages, check, startHost };
