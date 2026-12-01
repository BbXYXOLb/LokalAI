'use strict';
// Playwright: изолированный профиль или подключение к локальной сессии Chromium.
//
// Адаптер injectable: в тестах — фейк, в main/CLI — реальный playwright
// (подключается лениво, инструмент работает и без установленного playwright —
// при вызове вернёт понятную ошибку).
const path = require('path');
const fs = require('fs');

// Реальный адаптер на playwright (ленивая загрузка).
async function createPlaywrightAdapter({ profileDir, session }) {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch (e) {
    throw new Error('playwright не установлен (npm i playwright)');
  }
  let browser;
  let context;
  let page;
  if (session?.mode === 'user') {
    const channel = ['chrome', 'msedge'].includes(session.channel) ? session.channel : null;
    if (!channel && (!Number.isInteger(session.port) || session.port < 1024 || session.port > 65535)) {
      throw new Error('Укажите порт локального браузера');
    }
    const endpoint = channel || 'http://127.0.0.1:' + session.port;
    try {
      browser = await chromium.connectOverCDP(endpoint, { timeout: 30000, noDefaults: true, isLocal: true });
      context = browser.contexts()[0];
      if (!context) throw new Error('Браузер не предоставил профиль');
      page = await context.newPage();
      await page.bringToFront();
    } catch {
      await browser?.close().catch(() => {});
      throw new Error('Не удалось подключиться к ' + endpoint + '. Включите удалённую отладку в браузере и подтвердите подключение, если он попросит.');
    }
  } else {
    context = await chromium.launchPersistentContext(profileDir, { headless: true });
    page = context.pages()[0] || await context.newPage();
  }
  return {
    isOpen: () => !page.isClosed() && (!browser || browser.isConnected()),
    async goto(url) {
      const resp = await page.goto(String(url), { waitUntil: 'load', timeout: 120000 });
      return { url: page.url(), status: resp ? resp.status() : null, title: await page.title() };
    },
    async screenshot(args) {
      const p = args.path ? path.resolve(args.path) : path.join(profileDir, 'shot-' + Date.now() + '.png');
      fs.mkdirSync(path.dirname(p), { recursive: true });
      await page.screenshot({ path: p, fullPage: !!args.fullPage });
      return { path: p };
    },
    async eval(args) {
      const result = await page.evaluate(String(args.expression));
      let out = result;
      try {
        JSON.parse(JSON.stringify(result));
      } catch (e) {
        out = String(result);
      }
      return { result: out };
    },
    async click(args) {
      await page.click(String(args.selector), { timeout: 15000 });
      return { ok: true };
    },
    async type(args) {
      await page.type(String(args.selector), String(args.text), { timeout: 15000 });
      return { ok: true };
    },
    async close() {
      if (browser) await browser.close(); // Disconnect CDP and leave the user's tabs open.
      else await context.close();
      return { ok: true };
    },
  };
}

function createBrowserTools(opts = {}) {
  const profileDir = opts.profileDir || 'data/browser';
  let adapterPromise = null; // ленивый singleton

  async function getAdapter() {
    if (adapterPromise) {
      const existing = adapterPromise;
      const active = await existing;
      if (active.isOpen?.() !== false) return active;
      if (adapterPromise === existing) await close();
      return getAdapter();
    }
    const pending = Promise.resolve().then(() => (opts.createAdapter || createPlaywrightAdapter)({
      profileDir, session: opts.getSession?.(),
    }));
    adapterPromise = pending;
    try {
      return await pending;
    } catch (error) {
      if (adapterPromise === pending) adapterPromise = null;
      throw error;
    }
  }

  async function close() {
    const previous = adapterPromise;
    adapterPromise = null;
    if (previous) {
      const adapter = await previous.catch(() => null);
      await adapter?.close();
    }
    return { ok: true };
  }

  const mk = (name, description, schema, fn) => ({
    name,
    description,
    inputSchema: schema,
    async run(args) {
      const a = await getAdapter();
      return fn(a, args);
    },
  });

  const tools = [
    mk('browser.goto', 'Открыть URL в рабочей вкладке браузера.', {
      type: 'object',
      properties: { url: { type: 'string', description: 'URL' } },
      required: ['url'],
    }, (a, args) => {
      const url = String(args?.url);
      if (opts.hasProjects?.() && !['http:', 'https:'].includes(new URL(url).protocol)) throw new Error('Включены рабочие директории: браузер поддерживает только HTTP и HTTPS');
      return a.goto(url);
    }),
    mk('browser.screenshot', 'Скриншот страницы (PNG).', {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Путь для PNG (по умолчанию data/browser)' },
        fullPage: { type: 'boolean', description: 'Вся страница (не только видимая)' },
      },
    }, (a, args) => {
      if (args?.path) opts.protect?.(path.resolve(args.path), 'edit');
      return a.screenshot(args || {});
    }),
    mk('browser.eval', 'Выполнить JS-выражение в контексте страницы.', {
      type: 'object',
      properties: { expression: { type: 'string', description: 'JS-выражение' } },
      required: ['expression'],
    }, (a, args) => a.eval(args)),
    mk('browser.click', 'Клик по элементу (CSS-селектор).', {
      type: 'object',
      properties: { selector: { type: 'string', description: 'CSS-селектор' } },
      required: ['selector'],
    }, (a, args) => a.click(args)),
    mk('browser.type', 'Набрать текст в поле (CSS-селектор).', {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS-селектор' },
        text: { type: 'string', description: 'Текст' },
      },
      required: ['selector', 'text'],
    }, (a, args) => a.type(args)),
    {
      name: 'browser.close',
      description: 'Закрыть отдельный браузер LokalAI или отсоединиться от браузера пользователя.',
      inputSchema: { type: 'object', properties: {} },
      run: close,
    },
  ];
  // Управляемое закрытие набора (для registry.close()).
  return { tools, close };
}

module.exports = { createBrowserTools, createPlaywrightAdapter };