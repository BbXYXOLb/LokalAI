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

    const req = http.request(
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
          res.on('end', () => reject(new Error(`HTTP ${res.statusCode}: ${errd}`)));
          return;
        }
        let buffer = '';
        let content = '';
        let reasoning = '';
        let usage = null;
        let firstTokenAt = null;
        const t0 = Date.now();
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
        res.on('end', () => {
          const ms = Date.now() - t0;
          resolve({
            content,
            reasoning,
            usage,
            timing: { ms, tokPerSec: computeTiming(usage, ms), ttft: firstTokenAt ? firstTokenAt - t0 : null },
          });
        });
      }
    );
    req.on('error', (e) => reject(e));
    if (opts.timeoutMs) req.setTimeout(opts.timeoutMs, () => { const err = new Error('stream timeout'); req.destroy(err); });
    if (opts.signal) {
      try {
        opts.signal.addEventListener('abort', () => req.destroy());
      } catch (e) {
        /* ignore */
      }
    }
    req.write(payload);
    req.end();
  });
}

module.exports = { health, listModels, chatComplete, chatStream };
