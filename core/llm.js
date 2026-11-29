'use strict';
// OpenAI-совместимый клиент llama.cpp (/v1/chat/completions): non-stream + stream.
const http = require('http');
const config = require('./config');
const net = require('./net');

function eng() {
  return config.getConfig().engine;
}
function base() {
  const e = eng();
  return `http://${e.host}:${e.port}`;
}
function authHeaders() {
  const e = eng();
  return { Authorization: `Bearer ${e.apiKey}` };
}

async function health() {
  try {
    const r = await net.httpJson('GET', `${base()}/health`, { timeoutMs: 4000 });
    return !!(r.data && r.data.status === 'ok');
  } catch (e) {
    return false;
  }
}

async function listModels() {
  const r = await net.httpJson('GET', `${base()}/v1/models`, { headers: authHeaders(), timeoutMs: 8000 });
  return r.data;
}

function computeTiming(usage, ms) {
  let tokPerSec = null;
  if (usage && usage.completion_tokens && ms > 0) {
    tokPerSec = Math.round((usage.completion_tokens / (ms / 1000)) * 10) / 10;
  }
  return tokPerSec;
}

async function chatComplete(messages, opts = {}) {
  const e = eng();
  const body = { model: opts.model || e.modelId, messages, stream: false };
  if (opts.temperature != null) body.temperature = opts.temperature;
  if (opts.maxTokens != null) body.max_tokens = opts.maxTokens;
  if (opts.stop) body.stop = opts.stop;
  const t0 = Date.now();
  const r = await net.httpJson('POST', `${base()}/v1/chat/completions`, {
    headers: authHeaders(),
    body,
    timeoutMs: opts.timeoutMs || 600000,
  });
  const ms = Date.now() - t0;
  const choice = r.data && r.data.choices && r.data.choices[0];
  const msg = choice && choice.message ? choice.message : {};
  const content = typeof msg.content === 'string' ? msg.content : '';
  const reasoning = msg.reasoning_content || msg.reasoning || '';
  const usage = (r.data && r.data.usage) || null;
  return { content, reasoning, usage, timing: { ms, tokPerSec: computeTiming(usage, ms) }, raw: r.data };
}

function chatStream(messages, opts = {}) {
  return new Promise((resolve, reject) => {
    const e = eng();
    const body = { model: opts.model || e.modelId, messages, stream: true };
    if (opts.temperature != null) body.temperature = opts.temperature;
    if (opts.maxTokens != null) body.max_tokens = opts.maxTokens;
    if (opts.stop) body.stop = opts.stop;
    if (opts.tools) body.tools = opts.tools;
    if (opts.thinking != null) body.thinking = opts.thinking;
    body.stream_options = { include_usage: true };
    const payload = JSON.stringify(body);

    // Один и только один исход (resolve/reject) — защита от двойного
    // завершения и «зависшего» статуса в GUI.
    let settled = false;
    let content = '';
    let reasoning = '';
    let usage = null;
    let firstTokenAt = null;
    const t0 = Date.now();
    let req = null;
    // Сигнал отмены: принимаем и AbortSignal, и AbortController (в новых
    // Node контроллер уже не наследует EventTarget — listener только на
    // самом сигнале).
    let abortSignal = null;
    if (opts.signal) {
      abortSignal =
        typeof opts.signal.addEventListener === 'function'
          ? opts.signal
          : opts.signal.signal || null;
    }
    const onAbort = () => {
      if (req) req.destroy();
    };
    const finish = (err, extra) => {
      if (settled) return;
      settled = true;
      if (abortSignal) {
        try {
          abortSignal.removeEventListener('abort', onAbort);
        } catch (err) {
          /* ignore */
        }
      }
      if (req) req.removeAllListeners();
      if (err) reject(err);
      else resolve(Object.assign({ content, reasoning, usage, timing: { ms: Date.now() - t0, tokPerSec: computeTiming(usage, Date.now() - t0), ttft: firstTokenAt ? firstTokenAt - t0 : null } }, extra || {}));
    };
    const abortedByUser = () => !!(abortSignal && abortSignal.aborted);

    req = http.request(
      `${base()}/v1/chat/completions`,
      {
        method: 'POST',
        headers: Object.assign(
          { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
          authHeaders(),
          { 'Content-Length': Buffer.byteLength(payload) }
        ),
      },
      (res) => {
        if (res.statusCode !== 200) {
          let errd = '';
          res.on('data', (c) => (errd += c));
          res.on('end', () => finish(new Error(`HTTP ${res.statusCode}: ${errd}`)));
          res.on('error', () => finish(new Error(`HTTP ${res.statusCode}`)));
          return;
        }
        let buffer = '';
        res.on('data', (chunk) => {
          buffer += chunk.toString('utf8');
          let idx;
          while ((idx = buffer.indexOf('\n')) >= 0) {
            let line = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 1);
            line = line.replace(/\r$/, '');
            if (!line.startsWith('data:')) continue;
            const dataStr = line.slice(5).trim();
            if (dataStr === '[DONE]') continue;
            try {
              const evt = JSON.parse(dataStr);
              const ch = evt.choices && evt.choices[0];
              const d = ch && ch.delta ? ch.delta : {};
              const rDelta = d.reasoning_content || d.reasoning || '';
              if (rDelta) {
                reasoning += rDelta;
                if (opts.onReasoningDelta) opts.onReasoningDelta(rDelta, reasoning);
              }
              const delta = d.content || '';
              if (delta) {
                if (firstTokenAt == null) firstTokenAt = Date.now();
                content += delta;
                if (opts.onDelta) opts.onDelta(delta, content);
              }
              if (evt.usage) usage = evt.usage;
            } catch (err) {
              /* partial line */
            }
          }
        });
        res.on('end', () => finish(null));
        res.on('error', () => finish(abortedByUser() ? null : new Error('stream error (ошибка потока)')));
      }
    );
    req.on('error', (e) => {
      if (abortedByUser()) finish(null, { aborted: true });
      else finish(e);
    });
    // Соединение закрылось без 'end': отмена пользователем → мягкое завершение
    // с накопленным текстом; иначе — ошибка (частичный ответ уже в UI).
    req.on('close', () => {
      if (abortedByUser()) finish(null, { aborted: true });
      else finish(new Error('stream closed (поток закрыт)'));
    });
    if (opts.timeoutMs) req.setTimeout(opts.timeoutMs, () => req.destroy(new Error('stream timeout')));
    if (abortSignal) {
      try {
        if (abortSignal.aborted) req.destroy(new Error('aborted'));
        else abortSignal.addEventListener('abort', onAbort);
      } catch (err) {
        /* ignore */
      }
    }
    req.write(payload);
    req.end();
  });
}

module.exports = { health, listModels, chatComplete, chatStream };
