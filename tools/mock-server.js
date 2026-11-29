'use strict';
// Mock llama-server: OpenAI-совместимый API для тестов движка без загрузки модели.
// Логирует события в data/mock-server-events.jsonl (чтобы можно было проверить
// факт запуска/остановки процесса, а не только ответ API).
// Запуск: node tools\mock-server.js [--port 9901] [--model mock-llama] [--ready-delay 1.5]
const http = require('http');
const path = require('path');
const fs = require('fs');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const port = parseInt(arg('port', '9901'), 10);
const model = arg('model', 'mock-llama');
const readyDelay = parseFloat(arg('ready-delay', '1.5'));

const dataRoot = path.join(__dirname, '..', 'data');
fs.mkdirSync(dataRoot, { recursive: true });
const eventsFile = path.join(dataRoot, 'mock-server-events.jsonl');
function logEvent(type, extra) {
  const obj = { ts: new Date().toISOString(), type };
  if (extra) Object.assign(obj, extra);
  try { fs.appendFileSync(eventsFile, JSON.stringify(obj) + '\n'); } catch (e) { /* ignore */ }
  console.log('[mock]', JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => (d += c));
    req.on('end', () => resolve(d));
  });
}
function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function createServer({ port, model, readyDelay, eventsFile }) {
  function logEvent(type, extra) {
    const obj = { ts: new Date().toISOString(), type };
    if (extra) Object.assign(obj, extra);
    try { fs.appendFileSync(eventsFile, JSON.stringify(obj) + '\n'); } catch (e) { /* ignore */ }
    console.log('[mock]', JSON.stringify(obj));
  }
  function readBody(req) {
    return new Promise((resolve) => {
      let d = '';
      req.on('data', (c) => (d += c));
      req.on('end', () => resolve(d));
    });
  }
  function send(res, code, obj) {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  }
  const server = http.createServer(async (req, res) => {
    const p = (req.url || '').split('?')[0];
    if (p === '/health') {
      logEvent('health');
      return send(res, 200, { status: 'ok' });
    }
    if (p === '/v1/models' && req.method === 'GET') {
      logEvent('v1.models');
      return send(res, 200, { data: [{ id: model, object: 'model', meta: { n_ctx: 2048 } }] });
    }
    if (p === '/v1/chat/completions' && req.method === 'POST') {
      logEvent('v1.chat.completions');
      let body = {};
      try { body = JSON.parse((await readBody(req)) || '{}'); } catch (e) { /* ignore */ }
      const last = (body.messages || [{}]).slice(-1)[0] || {};
      const text = 'MOCK: ' + String(last.content || '').slice(0, 80);
      return send(res, 200, {
        id: 'chatcmpl-mock',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      });
    }
    logEvent('notfound', { path: p });
    return send(res, 404, { error: { message: 'not found: ' + p, type: 'invalid_request_error' } });
  });
  function start() {
    return new Promise((resolve) => {
      // Имитируем время «загрузки модели»: слушаем порт только через readyDelay секунд.
      setTimeout(() => {
        logEvent('listen', { port, model });
        server.listen(port, '127.0.0.1', () => {
          console.log(`[mock] ready on http://127.0.0.1:${port}`);
          resolve(server);
        });
      }, readyDelay * 1000);
    });
  }
  function stop() {
    return new Promise((resolve) => {
      logEvent('closing');
      server.close(() => resolve());
    });
  }
  return { server, start, stop, logEvent };
}

module.exports = { createServer };

if (require.main === module) {
  const dataRoot = path.join(__dirname, '..', 'data');
  fs.mkdirSync(dataRoot, { recursive: true });
  const eventsFile = path.join(dataRoot, 'mock-server-events.jsonl');
  const mock = createServer({ port, model, readyDelay, eventsFile });
  mock.start();
  process.on('SIGTERM', () => {
    mock.logEvent('SIGTERM');
    mock.stop().then(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  });
  process.on('SIGINT', () => {
    mock.logEvent('SIGINT');
    process.exit(0);
  });
}

