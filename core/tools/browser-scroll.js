'use strict';

function findScroller({ selector, itemSelector }) {
  const root = document.scrollingElement;
  const target = selector ? document.querySelector(selector) : root;
  if (!target) return null;
  const scrollable = (element) => element.scrollHeight > element.clientHeight + 1 &&
    /auto|scroll|overlay/.test(getComputedStyle(element).overflowY);
  if (target !== root) {
    for (let node = target; node && node !== root; node = node.parentElement) {
      if (scrollable(node)) return node;
    }
  }
  for (const child of target.querySelectorAll(itemSelector ? '*' : 'div,section,main')) {
    if (scrollable(child) && (!itemSelector || child.querySelector(itemSelector))) return child;
  }
  return root;
}

function readScroller(element, { itemSelector, keyAttribute }) {
  const items = [];
  if (itemSelector) {
    for (const item of element.querySelectorAll(itemSelector)) {
      const text = (item.innerText || '').replace(/\s+/gu, ' ').trim().slice(0, 500);
      const key = (keyAttribute ? item.getAttribute(keyAttribute) : item.getAttribute('data-id') ||
        item.getAttribute('href') || item.querySelector('a[href]')?.getAttribute('href') || text)?.trim();
      if (key) items.push({ key: key.slice(0, 512), text });
      if (items.length >= 100) break;
    }
  }
  return { scrollTop: element.scrollTop, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight, items };
}

function createScroller(page) {
  const seen = new Map();
  return async function scroll(args, signal) {
    const { selector = '', itemSelector = '', keyAttribute = '', delta = 620, waitMs = 1200 } = args;
    if ([selector, itemSelector, keyAttribute].some((value) => typeof value !== 'string' || value.length > 500) ||
        !Number.isInteger(delta) || !delta || Math.abs(delta) > 4000 ||
        !Number.isInteger(waitMs) || waitMs < 100 || waitMs > 5000) throw new Error('Проверьте селекторы, направление и ожидание прокрутки');
    signal?.throwIfAborted();
    const target = await page.evaluateHandle(findScroller, { selector, itemSelector });
    try {
      const element = target.asElement();
      if (!element) throw new Error('Контейнер прокрутки не найден');
      const options = { itemSelector, keyAttribute };
      const before = await element.evaluate(readScroller, options);
      const source = JSON.stringify([page.url(), selector, itemSelector, keyAttribute]);
      if (!seen.has(source) && seen.size >= 24) seen.delete(seen.keys().next().value);
      const keys = seen.get(source) || new Set();
      seen.set(source, keys);
      const items = new Map();
      const collect = (snapshot) => {
        for (const entry of snapshot.items) {
          if (keys.has(entry.key)) continue;
          items.set(entry.key, entry);
          keys.add(entry.key);
        }
        // Keep enough history for large lists while raw results are persisted by data.merge.
        while (keys.size > 20000) keys.delete(keys.values().next().value);
      };
      collect(before);
      const initialCount = items.size;
      const box = await element.boundingBox();
      const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      const left = Math.max(0, box?.x ?? viewport.width);
      const top = Math.max(0, box?.y ?? viewport.height);
      const right = Math.min(viewport.width, (box?.x ?? 0) + (box?.width ?? 0));
      const bottom = Math.min(viewport.height, (box?.y ?? 0) + (box?.height ?? 0));
      if (right <= left || bottom <= top) throw new Error('Контейнер прокрутки вне видимой области');
      await page.mouse.move((left + right) / 2, (top + bottom) / 2);
      await page.mouse.wheel(0, delta);
      let after = before;
      const deadline = Date.now() + waitMs;
      do {
        signal?.throwIfAborted();
        await page.waitForTimeout(80);
        after = await element.evaluate(readScroller, options);
        collect(after);
        if (items.size > initialCount || (!itemSelector && after.scrollTop !== before.scrollTop)) break;
      } while (Date.now() < deadline);
      const moved = after.scrollTop !== before.scrollTop;
      const grew = after.scrollHeight > before.scrollHeight;
      const newItems = items.size - initialCount;
      const atEnd = delta > 0 && after.scrollTop + after.clientHeight >= after.scrollHeight - 2;
      const challenge = /captcha|капча|проверка браузера|проверяем, что вы не робот/i.test(await page.title());
      const reason = challenge ? 'challenge' : moved || grew || newItems ? null :
        atEnd ? 'end-or-waiting-for-data' : 'no-change-try-another-container';
      const dimensions = ({ scrollTop, scrollHeight, clientHeight }) => ({ scrollTop, scrollHeight, clientHeight });
      return { before: dimensions(before), after: dimensions(after), moved, grew, newItems, atEnd, reason, items: [...items.values()] };
    } finally { await target.dispose(); }
  };
}

module.exports = { createScroller };
