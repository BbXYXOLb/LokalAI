'use strict';
// Одноразовая диагностика авторизации (без повторов): 3 запроса, без ретраев.
// 1) GET /health БЕЗ ключа   — ожидаем: 200 (не защищён) или 401 (защищён).
// 2) GET /health С ключом    — ожидаем 200 {"status":"ok"}.
// 3) GET /v1/models С ключом — ожидаем 200 со списком моделей.
const http = require('http');
function probe(p, headers) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: 8003, path: p, headers: headers || {} }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve({ status: res.statusCode, body: d.slice(0, 400) }));
    });
    req.on('error', (e) => resolve({ error: String(e) }));
    req.setTimeout(8000, () => {
      try { req.destroy(); } catch (e) { /* ignore */ }
      resolve({ error: 'timeout' });
    });
    req.end();
  });
}
(async () => {
  console.log('1) /health no-auth :', JSON.stringify(await probe('/health')));
  console.log('2) /health +key    :', JSON.stringify(await probe('/health', { Authorization: 'Bearer llamacpp' })));
  console.log('3) /v1/models +key :', JSON.stringify(await probe('/v1/models', { Authorization: 'Bearer llamacpp' })));
})();
