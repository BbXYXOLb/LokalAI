'use strict';
// Браузер (ARCHITECTURE.md §8): playwright, изолированный профиль в data/browser.
//
// Адаптер injectable: в тестах — фейк, в main/CLI — реальный playwright
// (подключается лениво, инструмент работает и без установленного playwright —
// при вызове вернёт понятную ошибку).
const path = require('path');
const fs = require('fs');

// Реальный адаптер на playwright (ленивая загрузка).
async function createPlaywrightAdapter({ profileDir }) {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch (e) {
    throw new Error('playwright не установлен (npm i playwright)');
  }
  const context = await chromium.launchPersistentContext(profileDir, { headless: true });
  const page = context.pages()[0] || (await context.newPage());
  let closed = false;
  return {
    _context: context,
    async _ensurePage() {
      if (closed) throw new Error('браузер закрыт, вызовите browser.open заново');
      return page;
    },
    async goto(url) {
      const resp = await page.goto(String(url), { waitUntil: 'load', timeout: 30000 });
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
      if (!closed) {
        closed = true;
        await context.close();
      }
      return { ok: true };
    },
  };
}

function createBrowserTools(opts = {}) {
  const profileDir = opts.profileDir || 'data/browser';
  let adapterPromise = null; // ленивый singleton

  function getAdapter() {
    if (!adapterPromise) {
      adapterPromise = (opts.createAdapter || createPlaywrightAdapter)({ profileDir });
    }
    return adapterPromise;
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
    mk('browser.goto', 'Открыть URL в браузере (headless).', {
      type: 'object',
      properties: { url: { type: 'string', description: 'URL' } },
      required: ['url'],
    }, (a, args) => a.goto(String(args && args.url))),
    mk('browser.screenshot', 'Скриншот страницы (PNG).', {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Путь для PNG (по умолчанию data/browser)' },
        fullPage: { type: 'boolean', description: 'Вся страница (не только видимая)' },
      },
    }, (a, args) => a.screenshot(args || {})),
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
      description: 'Закрыть браузер.',
      inputSchema: { type: 'object', properties: {} },
      async run() {
        const a = await getAdapter();
        return a.close();
      },
    },
  ];
  // Управляемое закрытие набора (для registry.close()).
  return { tools, close: () => (adapterPromise ? adapterPromise.then((a) => a.close()).catch(() => {}) : Promise.resolve()) };
}

module.exports = { createBrowserTools, createPlaywrightAdapter };