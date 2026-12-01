'use strict';
// Тесты веб-инструментов: web.search / web.read.
// Локальный HTTP mock (http.createServer) + реальный global fetch (Node 18+).
// Без внешней сети, без модели, без Electron.
const http = require('http');
const assert = require('assert');

const webMod = require('../core/tools/web');
const registryMod = require('../core/tools/registry');
const toolsIndex = require('../core/tools/index');

// Разметка в стиле DuckDuckGo html-версии (проверена на live-ответе).
const DDG_HTML = [
  '<!DOCTYPE html><html><head><title>DuckDuckGo</title></head><body>',
  '<div class="result results_links web-result">',
  '<h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpage1&amp;rut=abc">Example Page One</a></h2>',
  '<a class="result__snippet" href="#">Snippet one: about <b>topic</b> &amp; more.</a>',
  '</div>',
  '<div class="result results_links web-result">',
  '<h2 class="result__title"><a rel="nofollow" class="result__a" href="https://example.org/page2">Example Page Two</a></h2>',
  '<a class="result__snippet" href="#">Snippet two.</a>',
  '</div>',
  '<div class="result results_links web-result">',
  '<h2 class="result__title"><a rel="nofollow" class="result__a" href="https://example.net/page3">Example Page Three</a></h2>',
  '<a class="result__snippet" href="#">Snippet three.</a>',
  '</div>',
  '</body></html>',
].join('\n');

// Разметка в стиле Bing: блоки b_algo.
const BING_HTML = [
  '<!DOCTYPE html><html><body><ol id="b_results">',
  '<li class="b_algo"><h2><a href="https://site1.example/story">Bing Title One</a></h2><p class="b_caption">Bing snippet one.</p></li>',
  '<li class="b_algo"><h2><a href="https://site2.example/post">Bing Title Two</a></h2><p class="b_caption">Bing snippet two.</p></li>',
  '<li class="b_algo"><h2><a href="https://example.org/page2">Example Page Two</a></h2><p class="b_caption">dup</p></li>',
  '</ol></body></html>',
].join('\n');

// wttr.in format=j1 (подмножество для теста).
const WTTR_JSON = JSON.stringify({
  current_condition: [
    { temp_C: '12', FeelsLikeC: '10', humidity: '70', windspeedKmph: '5', weatherDesc: [{ value: 'Облачно' }] },
  ],
  nearest_area: [{ areaName: [{ value: 'Moscow' }] }],
  weather: [
    { date: '2026-01-12', maxtempC: '15', mintempC: '5', hourly: [{ time: '1200', weatherDesc: [{ value: 'Облачно' }] }] },
    { date: '2026-01-13', maxtempC: '14', mintempC: '4', hourly: [{ time: '1200', weatherDesc: [{ value: 'Дождь' }] }] },
    { date: '2026-01-14', maxtempC: '16', mintempC: '6', hourly: [{ time: '1200', weatherDesc: [{ value: 'Ясно' }] }] },
  ],
});

// Страница для web.read: сущности, script, style, nav, footer.
const PAGE_HTML = [
  '<!DOCTYPE html><html><head><title>Test Page — Header</title><script>head-script</script></head><body>',
  '<nav>menu-item menu-item</nav>',
  '<script>var hidden = "script-text";</script>',
  '<style>.x { color: red; }</style>',
  '<h1>Heading</h1>',
  '<p>First paragraph: &amp; entities &#x27;quotes&#x27; and &nbsp;nbsp.</p>',
  '<p>Second paragraph.</p>',
  '<footer>footer-text</footer>',
  '</body></html>',
].join('\n');

// Маршруты:
//   /            — warmup (200)
//   /html?q=     — DDG: q=none|fallback → пусто, q=err500 → 500, q=202 → сначала 202, потом 200,
//                  q=slowddg → DDG_HTML после 300 мс (тест конкурентного старта)
//   /bing?q=     — Bing: q=none → пусто, q=err500 → 500, иначе BING_HTML
//   /weather/<city> — mock wttr.in: city=err → 500, city=nowhere → 404, иначе 200 WTTR_JSON
//   /page        — 200 PAGE_HTML
//   /page404     — 404
//   /slow        — 400 мс задержка
const reqLog = []; // { p, q, t } — журнал запросов (тест параллельного старта)
function startServer() {
  let count202 = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const q = u.searchParams.get('q') || '';
    const html200 = (body) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(body);
    };
    const plain = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'text/plain' });
      res.end(body);
    };
    if (u.pathname === '/') {
      html200('<html><body>warmup</body></html>');
      return;
    }
    if (u.pathname === '/html') {
      reqLog.push({ p: u.pathname, q, t: Date.now() });
      if (q === 'slowddg') {
        setTimeout(() => html200(DDG_HTML), 300);
        return;
      }
      if (q === 'none' || q === 'fallback') {
        html200('<html><body>no results</body></html>');
        return;
      }
      if (q === 'err500') {
        plain(500, 'boom');
        return;
      }
      if (q === '202') {
        count202++;
        if (count202 === 1) {
          plain(202, 'challenge');
          return;
        }
        html200(DDG_HTML);
        return;
      }
      html200(DDG_HTML);
      return;
    }
    if (u.pathname === '/bing') {
      reqLog.push({ p: u.pathname, q, t: Date.now() });
      if (q === 'none') {
        html200('<html><body>no results</body></html>');
        return;
      }
      if (q === 'err500') {
        plain(500, 'boom');
        return;
      }
      html200(BING_HTML);
      return;
    }
    if (u.pathname.indexOf('/weather/') === 0) {
      reqLog.push({ p: u.pathname, q: '', t: Date.now() });
      const city = decodeURIComponent(u.pathname.slice('/weather/'.length));
      if (city === 'err') {
        plain(500, 'upstream error');
        return;
      }
      if (city === 'nowhere') {
        plain(404, 'not found: ' + city);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(WTTR_JSON);
      return;
    }
    if (u.pathname === '/page') {
      html200(PAGE_HTML);
      return;
    }
    if (u.pathname === '/page404') {
      plain(404, 'not found');
      return;
    }
    if (u.pathname === '/slow') {
      setTimeout(() => html200('<html><body>late</body></html>'), 400);
      return;
    }
    plain(404, 'nf');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}
async function main() {
  const server = await startServer();
  const base = 'http://127.0.0.1:' + server.address().port;

  // ---------- юнит: сущности и парсеры ----------
  assert.strictEqual(webMod.decodeEntities('&#x27;&#39;&amp;&lt;'), "''&<", 'decodeEntities: численные+именованные');
  assert.strictEqual(webMod.decodeEntities('&#8217;'), '’', 'decodeEntities: 8217 → ’');
  assert.strictEqual(webMod.decodeEntities('a &amp; b'), 'a & b', 'decodeEntities: &amp; последним');

  let d = webMod.parseDDG(DDG_HTML, 10);
  assert.strictEqual(d.length, 3, 'parseDDG: 3 результата');
  assert.strictEqual(d[0].url, 'https://example.com/page1', 'parseDDG: uddg-декод');
  assert.strictEqual(d[0].title, 'Example Page One', 'parseDDG: заголовок');
  assert.ok(d[0].snippet.includes('topic') && d[0].snippet.includes('& more'), 'parseDDG: сниппет чистый');
  assert.strictEqual(d[1].url, 'https://example.org/page2', 'parseDDG: прямой href');
  assert.strictEqual(webMod.parseDDG('<html><body></body></html>', 5).length, 0, 'parseDDG: пусто');
  assert.strictEqual(webMod.parseDDG(DDG_HTML, 2).length, 2, 'parseDDG: лимит');

  d = webMod.parseBing(BING_HTML, 10);
  assert.strictEqual(d.length, 3, 'parseBing: 3 результата');
  assert.strictEqual(d[0].title, 'Bing Title One', 'parseBing: заголовок');
  assert.strictEqual(d[0].url, 'https://site1.example/story', 'parseBing: url');
  assert.strictEqual(d[0].snippet, 'Bing snippet one.', 'parseBing: сниппет');
  assert.strictEqual(webMod.parseBing('<html></html>', 5).length, 0, 'parseBing: пусто');
  d = webMod.parseBing(
    '<html><body><div><h2><a href="https://ext.example/x">Ext</a></h2><h2><a href="https://www.bing.com/features">Internal</a></h2></div></body></html>',
    5
  );
  assert.strictEqual(d.length, 1, 'parseBing: обобщённый h2>a, внутренние отброшены');
  assert.strictEqual(d[0].url, 'https://ext.example/x', 'parseBing: внешняя ссылка');

  const text = webMod.extractText(PAGE_HTML);
  assert.ok(text.includes("First paragraph: & entities 'quotes' and nbsp."), 'extractText: сущности декодированы');
  assert.ok(text.includes('Second paragraph.'), 'extractText: параграфы');
  assert.ok(text.includes('Heading'), 'extractText: заголовки');
  assert.ok(!text.includes('script-text') && !text.includes('head-script'), 'extractText: script вырезан');
  assert.ok(!text.includes('menu-item'), 'extractText: nav вырезан');
  assert.ok(!text.includes('footer-text'), 'extractText: footer вырезан');
  assert.ok(!text.includes('color: red'), 'extractText: style вырезан');
  assert.ok(!/<[a-z]/i.test(text), 'extractText: тегов нет');
  assert.strictEqual(webMod.extractTitle(PAGE_HTML), 'Test Page — Header', 'extractTitle');
  assert.strictEqual(webMod.extractTitle('<html></html>'), '', 'extractTitle: нет title');
  console.log('ok   - парсеры и extractText');

  // ---------- web.search через registry ----------
  const reg = registryMod.createRegistry();
  reg.addMany(
    webMod.createWebTools({
      fetchFn: fetch,
      timeoutMs: 3000,
      maxResults: 8,
      maxChars: 10000,
      ddgWarmupUrl: base + '/',
      ddgSearchUrl: base + '/html',
      bingSearchUrl: base + '/bing',
      weatherBase: base + '/weather/',
    })
  );
  assert.deepStrictEqual(reg.names(), ['weather', 'web.read', 'web.search'], 'web: имена');
  assert.strictEqual(reg.openai().length, 3, 'web: openai()');

  let r = await reg.call('web.search', { query: 'example' });
  assert.ok(r.ok, 'web.search: ok — ' + (r.ok ? '' : r.error));
  assert.strictEqual(r.result.count, 3, 'web.search: 3 результата');
  assert.deepStrictEqual(r.result.engines, ['ddg'], 'web.search: движок ddg');
  assert.strictEqual(r.result.results[0].url, 'https://example.com/page1', 'web.search: uddg-декод');
  assert.ok(r.result.results[0].snippet.includes('topic'), 'web.search: сниппет');
  assert.ok(r.result.ms >= 0, 'web.search: ms');

  r = await reg.call('web.search', { query: 'example', maxResults: 2 });
  assert.ok(r.ok && r.result.count === 2 && r.result.results.length === 2, 'web.search: maxResults=2');

  // Fallback: DDG отдал пусто → Bing
  r = await reg.call('web.search', { query: 'fallback' });
  assert.ok(r.ok, 'web.search fallback: ok');
  assert.strictEqual(r.result.count, 3, 'web.search fallback: результаты bing');
  assert.deepStrictEqual(r.result.engines, ['ddg', 'bing'], 'web.search fallback: оба движка');
  assert.strictEqual(r.result.results[0].url, 'https://site1.example/story', 'web.search fallback: url bing');

  // Оба пустые → ok с пустым списком
  r = await reg.call('web.search', { query: 'none' });
  assert.ok(r.ok && r.result.count === 0 && r.result.note, 'web.search: ничего не найдено');

  // Оба упали (HTTP 500) → ошибка
  r = await reg.call('web.search', { query: 'err500' });
  assert.ok(!r.ok && /поиск не удался/.test(r.error) && /500/.test(r.error), 'web.search: оба движка упали');

  // 202 «проверка» → warmup + повтор
  r = await reg.call('web.search', { query: '202' });
  assert.ok(r.ok && r.result.count === 3, 'web.search: 202 → повтор сработал');

  // Валидация аргументов
  r = await reg.call('web.search', {});
  assert.ok(!r.ok && /query/.test(r.error), 'web.search: нет query');
  r = await reg.call('web.search', { query: '   ' });
  assert.ok(!r.ok && /пустой/.test(r.error), 'web.search: пустой query');

  // Таймаут (оба движка висят)
  const regSlow = registryMod.createRegistry();
  regSlow.addMany(
    webMod.createWebTools({
      fetchFn: fetch,
      timeoutMs: 200,
      ddgSearchUrl: base + '/slow',
      bingSearchUrl: base + '/slow',
    })
  );
  r = await regSlow.call('web.search', { query: 'slow' });
  assert.ok(!r.ok && /таймаут/.test(r.error), 'web.search: таймаут');

  // Сеть недоступна (оба движка)
  const regNo = registryMod.createRegistry();
  regNo.addMany(
    webMod.createWebTools({
      fetchFn: fetch,
      timeoutMs: 3000,
      ddgSearchUrl: 'http://127.0.0.1:1/html',
      bingSearchUrl: 'http://127.0.0.1:1/bing',
    })
  );
  r = await regNo.call('web.search', { query: 'x' });
  assert.ok(!r.ok && /сеть/.test(r.error), 'web.search: сетевая ошибка');
  console.log('ok   - web.search');

  // ---------- web.read ----------
  r = await reg.call('web.read', { url: base + '/page' });
  assert.ok(r.ok, 'web.read: ok — ' + (r.ok ? '' : r.error));
  assert.strictEqual(r.result.title, 'Test Page — Header', 'web.read: title');
  assert.strictEqual(r.result.status, 200, 'web.read: status');
  assert.strictEqual(r.result.url, base + '/page', 'web.read: finalUrl');
  assert.ok(r.result.contentType.includes('text/html'), 'web.read: contentType');
  assert.ok(!r.result.truncated, 'web.read: без обрезания');
  assert.ok(r.result.text.startsWith('<<<DATA\n'), 'web.read: <<<DATA');
  assert.ok(r.result.text.endsWith('\nDATA>>>'), 'web.read: DATA>>>');
  assert.ok(r.result.text.includes("First paragraph: & entities 'quotes' and nbsp."), 'web.read: текст со сущностями');
  assert.ok(!r.result.text.includes('script-text'), 'web.read: script не в тексте');

  r = await reg.call('web.read', { url: base + '/page404' });
  assert.ok(!r.ok && /404/.test(r.error), 'web.read: 404');
  r = await reg.call('web.read', { url: 'not a url' });
  assert.ok(!r.ok && /URL/.test(r.error), 'web.read: некорректный URL');
  r = await reg.call('web.read', { url: 'ftp://example.com/x' });
  assert.ok(!r.ok && /http/.test(r.error), 'web.read: только http/https');
  r = await reg.call('web.read', {});
  assert.ok(!r.ok && /url/.test(r.error), 'web.read: нет url');

  // Обрезание до maxChars
  const regSmall = registryMod.createRegistry();
  regSmall.addMany(
    webMod.createWebTools({
      fetchFn: fetch,
      timeoutMs: 3000,
      maxChars: 50,
      ddgSearchUrl: base + '/html',
      bingSearchUrl: base + '/bing',
    })
  );
  r = await regSmall.call('web.read', { url: base + '/page' });
  assert.ok(r.ok && r.result.truncated === true, 'web.read: флаг truncation');
  const inner = r.result.text.slice('<<<DATA\n'.length, r.result.text.length - '\nDATA>>>'.length);
  assert.strictEqual(inner.length, 50, 'web.read: текст ровно maxChars');
  console.log('ok   - web.read');

  // ---------- buildTools: регистрация по config ----------
  const regAll = toolsIndex.buildTools({
    limits: { maxToolResultChars: 20000 },
    safety: {},
    paths: {},
    web: { enabled: true, timeoutMs: 1000, maxResults: 5 },
  });
  const names = regAll.names();
  assert.ok(names.includes('web.search') && names.includes('web.read') && names.includes('weather'), 'buildTools: web-инструменты');
  assert.ok(names.includes('fs.read') && names.includes('terminal.run') && names.includes('browser.goto'), 'buildTools: остальные');
  const regOff = toolsIndex.buildTools({ limits: {}, safety: {}, paths: {}, web: { enabled: false } });
  assert.ok(!regOff.names().includes('web.search'), 'buildTools: web.enabled=false');
  console.log('ok   - buildTools');

  // ---------- weather (mock wttr.in) ----------
  let w = await reg.call('weather', { city: 'moscow' });
  assert.ok(w.ok, 'weather: ok — ' + (w.ok ? '' : w.error));
  assert.strictEqual(w.result.source, 'wttr.in', 'weather: source');
  assert.strictEqual(w.result.location, 'Moscow', 'weather: location');
  assert.strictEqual(w.result.tempC, 12, 'weather: tempC');
  assert.strictEqual(w.result.feelsLikeC, 10, 'weather: feelsLikeC');
  assert.strictEqual(w.result.humidityPct, 70, 'weather: humidityPct');
  assert.strictEqual(w.result.windKmph, 5, 'weather: windKmph');
  assert.strictEqual(w.result.desc, 'Облачно', 'weather: desc');
  assert.strictEqual(w.result.forecast.length, 3, 'weather: прогноз 3 дня');
  assert.strictEqual(w.result.forecast[0].date, '2026-01-12', 'weather: forecast date');
  assert.strictEqual(w.result.forecast[0].tempMaxC, 15, 'weather: forecast max');

  w = await reg.call('weather', {});
  assert.ok(!w.ok && /city/.test(w.error), 'weather: schema city required');

  w = await reg.call('weather', { city: '   ' });
  assert.ok(!w.ok && /пустой/.test(w.error), 'weather: пустой город');

  w = await reg.call('weather', { city: 'err' });
  assert.ok(!w.ok && /HTTP 500/.test(w.error), 'weather: HTTP 500');

  w = await reg.call('weather', { city: 'nowhere' });
  assert.ok(!w.ok && /HTTP 404/.test(w.error), 'weather: HTTP 404');
  console.log('ok   - weather');

  // ---------- extractWeatherCity ----------
  const c = webMod.extractWeatherCity;
  assert.strictEqual(c('погода в Москве'), 'москве', 'city: склонение');
  assert.strictEqual(c('какая погода будет в Москве сегодня'), 'москве', 'city: длинный вопрос');
  assert.strictEqual(c('погода'), null, 'city: без города');
  assert.strictEqual(c('сколько кг в 5 бананах'), null, 'city: цифры — не погода');
  assert.strictEqual(c('http://example.com'), null, 'city: URL — не погода');
  assert.strictEqual(c('what is the weather in Paris today'), 'paris', 'city: EN');
  assert.strictEqual(c('а'.repeat(90)), null, 'city: слишком длинно');
  assert.strictEqual(c('погода в санкт-петербурге'), 'санкт-петербурге', 'city: длинное название');
  console.log('ok   - extractWeatherCity');

  // ---------- web.search: погодный short-circuit ----------
  const searchReqCount = () => reqLog.filter((x) => x.p === '/html' || x.p === '/bing').length;
  let before = searchReqCount();
  r = await reg.call('web.search', { query: 'погода в москве' });
  assert.ok(r.ok, 'weather-shortcut: ok — ' + (r.ok ? '' : r.error));
  assert.deepStrictEqual(r.result.engines, ['wttr.in'], 'weather-shortcut: движок wttr.in');
  assert.strictEqual(r.result.count, 1, 'weather-shortcut: 1 результат');
  assert.ok(r.result.results[0].title.includes('Погода:'), 'weather-shortcut: заголовок');
  assert.strictEqual(r.result.weather.tempC, 12, 'weather-shortcut: поле weather');
  assert.strictEqual(searchReqCount(), before, 'weather-shortcut: DDG/Bing не запрошены');

  // wttr.in недоступен (500) → обычный поиск.
  r = await reg.call('web.search', { query: 'погода в err' });
  assert.ok(r.ok, 'weather-fallback: ok');
  assert.deepStrictEqual(r.result.engines, ['ddg'], 'weather-fallback: упал в DDG');
  assert.strictEqual(r.result.count, 3, 'weather-fallback: результаты поиска');
  assert.ok(!r.result.weather, 'weather-fallback: без поля weather');
  console.log('ok   - web.search: погодный short-circuit');

  // ---------- web.search: DDG и Bing стартуют параллельно ----------
  const reqBefore = reqLog.length;
  r = await reg.call('web.search', { query: 'slowddg' });
  assert.ok(r.ok, 'parallel-search: ok');
  assert.deepStrictEqual(r.result.engines, ['ddg'], 'parallel-search: приоритет DDG');
  assert.strictEqual(r.result.results.length, 3, 'parallel-search: результаты DDG');
  const htmlReqs = reqLog.slice(reqBefore).filter((x) => x.p === '/html');
  const bingReqs = reqLog.slice(reqBefore).filter((x) => x.p === '/bing');
  assert.strictEqual(htmlReqs.length, 1, 'parallel-search: DDG запрошен');
  assert.strictEqual(bingReqs.length, 1, 'parallel-search: Bing запрошен параллельно');
  assert.ok(Math.abs(htmlReqs[0].t - bingReqs[0].t) < 250, 'parallel-search: старты почти одновременно');
  console.log('ok   - web.search: DDG ∥ Bing (конкурентный старт)');

  // ---------- registry.meta() ----------
  const meta = reg.meta('web.search');
  assert.ok(meta && meta.parallel === true, 'meta: web.search parallel');
  assert.strictEqual(typeof meta.description, 'string', 'meta: description');
  assert.strictEqual(reg.meta('weather').parallel, true, 'meta: weather parallel');
  assert.strictEqual(reg.meta('web.read').parallel, true, 'meta: web.read parallel');
  assert.strictEqual(reg.meta('nope'), null, 'meta: unknown → null');
  console.log('ok   - registry.meta()');

  if (server.closeAllConnections) server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

main().then(
  () => {
    console.log('WEB-MOCK PASS');
    process.exit(0);
  },
  (e) => {
    console.error('WEB-MOCK FAIL:', e && e.stack ? e.stack : e);
    process.exit(1);
  }
);