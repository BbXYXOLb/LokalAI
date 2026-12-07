'use strict';
// Минимальный HTTP-клиент на встроенных модулях Node (без внешних зависимостей).
const http = require('http');
const https = require('https');
const { URL } = require('url');

function httpJson(method, url, { headers = {}, body = null, timeoutMs = 15000, maxBytes = Infinity, signal } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const payload = body == null ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const reqHeaders = Object.assign(
      { 'Content-Type': 'application/json', Accept: 'application/json' },
      headers
    );
    if (payload != null) reqHeaders['Content-Length'] = Buffer.byteLength(payload);

    const req = lib.request(u, { method, headers: reqHeaders, timeout: timeoutMs, signal }, (res) => {
      let data = '';
      let bytes = 0;
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > maxBytes) req.destroy(new Error('HTTP response exceeds the configured limit'));
        else data += chunk;
      });
      res.on('error', reject);
      res.on('end', () => {
        let parsed;
        try {
          parsed = data ? JSON.parse(data) : null;
        } catch (e) {
          parsed = data;
        }
        resolve({ status: res.statusCode, headers: res.headers, data: parsed });
      });
    });
    req.on('error', (e) => reject(e));
    req.on('timeout', () => {
      const err = new Error(`timeout after ${timeoutMs}ms`);
      try { req.destroy(err); } catch (e) { /* ignore */ }
      reject(err);
    });
    if (payload != null) req.write(payload);
    req.end();
  });
}

function httpGetText(url, opts = {}) {
  return httpJson('GET', url, opts).then((r) =>
    Promise.resolve(typeof r.data === 'string' ? r.data : JSON.stringify(r.data)));
}

module.exports = { httpJson, httpGetText };
