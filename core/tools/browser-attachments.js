'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { readCheckedFile } = require('../workspace-permissions');

const digest = (value) => createHash('sha256').update(value).digest('hex');
const maxBytes = 32 * 1024 * 1024;
const within = (base, target) => {
  const relative = path.relative(base, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
const mime = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.gif': 'image/gif', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.pdf': 'application/pdf', '.zip': 'application/zip' };

function identity(location) {
  return fs.lstatSync(location, { bigint: true });
}

function sameEntry(a, b) { return a.dev === b.dev && a.ino === b.ino; }

function withoutLinks(file) {
  const base = path.parse(file).root;
  let parent = fs.realpathSync.native(base);
  for (const component of path.relative(base, file).split(path.sep).filter(Boolean)) {
    const candidate = path.join(parent, component);
    const info = identity(candidate);
    if (info.isSymbolicLink() || (info.isFile() && info.nlink !== 1n)) {
      throw new Error('Вложения через ссылки запрещены');
    }
    const canonical = fs.realpathSync.native(candidate);
    // NTFS short names may expand, but the entry and its canonical parent must stay the same.
    if (!sameEntry(info, identity(canonical)) ||
        !sameEntry(identity(parent), identity(path.dirname(canonical))) ||
        (process.platform !== 'win32' && canonical !== candidate)) {
      throw new Error('Вложения через ссылки запрещены');
    }
    parent = canonical;
  }
  return parent;
}

function allowedRoot(root, file) {
  if (!within(root, file)) return false;
  const components = path.relative(root, file).split(path.sep).filter(Boolean);
  if (!components.length) return false;
  let ancestor = file;
  for (const _ of components) ancestor = path.dirname(ancestor);
  // Windows can host case-sensitive directories. Do not rely on path.win32's case folding alone.
  return sameEntry(identity(root), identity(ancestor));
}

function checkedFiles(names, { scope, sandboxRoot, allowedReadPaths = [], protect }) {
  if (!Array.isArray(names) || names.length < 1 || names.length > 10 || new Set(names).size !== names.length) {
    throw new Error('Укажите от 1 до 10 разных файлов');
  }
  if (scope && !scope.permissions().includes('share')) throw new Error('Включите передачу данных для этой рабочей директории');
  const roots = (scope ? [scope.root] : [sandboxRoot, ...allowedReadPaths]).map((root) => path.resolve(root));
  const check = (file) => {
    const volume = path.parse(file).root;
    const components = path.relative(volume, file).split(path.sep).filter(Boolean);
    let authorized;
    for (const root of roots) {
      const rootVolume = path.parse(root).root;
      if (path.relative(rootVolume, volume) || (process.platform !== 'win32' && !within(root, file))) continue;
      const depth = path.relative(rootVolume, root).split(path.sep).filter(Boolean).length;
      if (components.length <= depth) continue;
      try {
        const canonical = withoutLinks(root);
        // Verify the requested alias of the allowed root before touching the file itself.
        const prefix = withoutLinks(path.join(volume, ...components.slice(0, depth)));
        if (sameEntry(identity(canonical), identity(prefix))) {
          authorized = canonical;
          break;
        }
      } catch { /* Missing root or path through a link is not an allowed root. */ }
    }
    const error = 'Файл вне разрешённых папок или является ссылкой';
    if (!authorized) throw new Error(error);
    const canonical = withoutLinks(file);
    if (!allowedRoot(authorized, canonical)) throw new Error(error);
    if (scope) return scope.check(canonical, 'read');
    protect?.(canonical, 'read');
    return canonical;
  };
  let remaining = maxBytes;
  return names.map((name) => {
    if (typeof name !== 'string' || name.includes('\0') || /[\u0000-\u001f]/.test(name) ||
        name.split(/[\\/]/).includes('..') ||
        (process.platform === 'win32' && (name.replace(/^[a-z]:[\\/]/i, '').includes(':') ||
          /^[\\/]{2}[?.][\\/]/.test(name) ||
          name.split(/[\\/]/).some((part) => part !== '.' && /[ .]$/.test(part))))) throw new Error('Недопустимый путь к вложению');
    const file = path.resolve(scope?.root || sandboxRoot, name);
    let buffer;
    let canonical;
    try {
      buffer = readCheckedFile((target) => {
        canonical = check(target);
        return canonical;
      }, file, remaining);
    }
    catch (error) {
      if (error.code === 'ENOENT') throw new Error('Файл не найден. Проверьте путь через fs.list.');
      throw error;
    }
    remaining -= buffer.length;
    return { name: path.basename(canonical), mimeType: mime[path.extname(canonical).toLowerCase()] || 'application/octet-stream',
      buffer, hash: digest(buffer) };
  });
}

const layouts = {
  a: {
    title: '#MiddleColumn .chat-info .title, #MiddleColumn .ChatInfo .title, #MiddleColumn header .peer-title',
    preview: '.modal-dialog:has([data-testid="attachment-send"]), .AttachmentModal:not(:has(.modal-dialog [data-testid="attachment-send"]))',
    previewTitle: '.modal-title',
    caption: '#editable-message-text-modal, textarea',
    send: '[data-testid="attachment-send"]',
    cancel: 'button[title="Close"], button[aria-label="Close"], button[title="Закрыть"], button[aria-label="Закрыть"], button.close-button',
    outgoing: '#MiddleColumn .Message.own',
  },
  k: {
    title: '.chat .topbar .peer-title, .chat .topbar .chat-info .title',
    preview: '.popup-send-photo',
    previewTitle: '.popup-title',
    caption: '[contenteditable="true"], textarea',
    send: 'button.btn-primary.btn-color-primary, button.btn-send, button[title="Send"], button[aria-label="Send"], button[title="Отправить"], button[aria-label="Отправить"]',
    cancel: 'button.popup-close, button.btn-close, button[title="Close"], button[aria-label="Close"], button[title="Закрыть"], button[aria-label="Закрыть"]',
    outgoing: '.bubbles .bubble.is-out',
  },
};

function telegramLayout(url) {
  const target = new URL(url);
  return target.origin === 'https://web.telegram.org' ? layouts[target.pathname.split('/')[1]] : null;
}

function createAttachmentSession(page, profileDir, getLayout = telegramLayout) {
  let draft;
  let queue = Promise.resolve();
  const locked = (fn) => {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
  };
  const visible = (container, selector) => container.locator(selector).filter({ visible: true });
  const one = async (container, selector, description) => {
    const found = visible(container, selector);
    if (await found.count() !== 1) throw new Error('Не удалось однозначно определить ' + description);
    return found;
  };
  async function recipient(layout) {
    return (await (await one(page, layout.title, 'получателя Telegram')).innerText({ timeout: 5000 })).trim();
  }
  const summary = (item) => ({ recipient: item.recipient, files: item.files, caption: item.caption, mode: item.mode, ...(item.previewTitle ? { previewTitle: item.previewTitle } : {}) });
  async function checkMode(preview, item) {
    if (!item.layout.previewTitle) return;
    const title = (await (await one(preview, item.layout.previewTitle, 'заголовок предпросмотра')).innerText({ timeout: 5000 })).trim();
    const matches = item.mode === 'file' ? /\b(?:files?|documents?|audio)\b|файл|документ|аудио/iu :
      /\b(?:photos?|videos?|media|images?)\b|фото|видео|медиа|изображени/iu;
    if (!matches.test(title)) throw new Error('Предпросмотр не подтверждает выбранный режим. Отмените черновик и выберите нужный пункт меню.');
    if (item.previewTitle && item.previewTitle !== title) throw new Error('Режим предпросмотра изменился');
    item.previewTitle = title;
  }
  const journal = path.join(profileDir, 'telegram-attachment-attempts.log');
  function claim(keys) {
    fs.mkdirSync(profileDir, { recursive: true });
    const previous = fs.existsSync(journal) ? fs.readFileSync(journal, 'utf8') : '';
    const recorded = new Set(previous.split('\n'));
    if (keys.some((key) => recorded.has(key))) throw new Error('Вложения уже отправлялись этому получателю. Проверьте историю Telegram вручную.');
    fs.appendFileSync(journal, keys.join('\n') + '\n', { mode: 0o600 });
  }

  return {
    async guard(action) {
      if (draft && ['click', 'type', 'eval', 'goto'].includes(action)) {
        throw new Error('Открыт черновик Telegram. Используйте browser.telegram_send или browser.telegram_cancel.');
      }
    },
    upload(args, files, approve, signal) {
      return locked(async () => {
        if (draft) throw new Error('Сначала завершите текущий черновик Telegram');
        const url = page.url();
        if (!['http:', 'https:'].includes(new URL(url).protocol)) throw new Error('Сначала откройте страницу HTTP или HTTPS');
        const layout = getLayout(url);
        if (!layout && new URL(url).hostname === 'web.telegram.org') throw new Error('Откройте Telegram Web A (/a/) или K (/k/)');
        const target = layout ? await recipient(layout) : new URL(url).origin;
        if (layout && (!target || target !== args.recipient)) {
          throw new Error('Получатель не совпадает. Откройте нужный диалог и укажите точное имя из заголовка.');
        }
        const item = { url, layout, owner: args.owner, recipient: target, caption: layout ? (args.caption || '') : '',
          mode: args.mode || 'media', files: files.map(({ name }) => name), hashes: files.map(({ hash }) => hash).sort() };
        if (item.caption.length > 1024 || !['media', 'file'].includes(item.mode)) throw new Error('Недопустимая подпись или режим вложений');
        if (layout && await visible(page, layout.preview).count()) throw new Error('Закройте прежний предпросмотр вложений');
        if (!await approve('attach', summary(item), signal)) throw new Error('Прикрепление файлов отклонено');
        signal?.throwIfAborted();
        if (page.url() !== url || (layout && await recipient(layout) !== target)) throw new Error('Страница или получатель изменились');
        if (layout) draft = item;
        const payloads = files.map(({ name, mimeType, buffer }) => ({ name, mimeType, buffer }));
        if (args.chooser) {
          const pending = page.waitForEvent('filechooser', { timeout: 5000 });
          const [event] = await Promise.all([pending, page.locator(args.selector).click({ timeout: 5000 })]);
          signal?.throwIfAborted();
          if (page.url() !== url) throw new Error('Страница изменилась');
          if (payloads.length > 1 && !event.isMultiple()) throw new Error('Диалог принимает только один файл');
          await event.setFiles(payloads, { timeout: 5000 });
        } else {
          const input = page.locator(args.selector).and(page.locator('input[type="file"]'));
          await input.waitFor({ state: 'attached', timeout: 5000 }).catch(() => {
            throw new Error('Поле загрузки не найдено. Для кнопки прикрепления используйте browser.handle_file_chooser.');
          });
          if (payloads.length > 1 && await input.getAttribute('multiple') === null) {
            throw new Error('Поле загрузки принимает только один файл');
          }
          await input.setInputFiles(payloads, { timeout: 5000 });
        }
        if (!layout) return { attached: item.files, origin: target };
        const preview = visible(page, layout.preview);
        await preview.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {
          throw new Error('Предпросмотр не подтверждён. Используйте browser.telegram_cancel или проверьте вкладку вручную.');
        });
        await checkMode(preview, item);
        if (item.caption) await (await one(preview, layout.caption, 'поле подписи')).fill(item.caption, { timeout: 5000 });
        return { attached: item.files, preview: true, ...summary(item) };
      });
    },
    send(approve, signal, owner) {
      return locked(async () => {
        const item = draft;
        if (!item || item.owner !== owner) throw new Error('Сначала прикрепите файлы к черновику Telegram');
        if (item.attempted) return { status: 'uncertain', message: 'Отправка уже была инициирована. Проверьте историю вручную.' };
        const { layout, url } = item;
        async function controls() {
          if (page.url() !== url || await recipient(layout) !== item.recipient) throw new Error('Получатель изменился');
          const preview = await one(page, layout.preview, 'предпросмотр вложений');
          await checkMode(preview, item);
          const caption = visible(preview, layout.caption);
          const count = await caption.count();
          if (count > 1) throw new Error('Не удалось однозначно определить подпись');
          const actual = count === 1 ? await caption.evaluate((el) => el.value ?? el.innerText) : '';
          if (actual.trim() !== item.caption.trim()) throw new Error('Подпись изменилась. Проверьте черновик вручную.');
          return one(preview, layout.send, 'кнопку отправки');
        }
        await controls();
        if (!await approve('send', summary(item), signal)) return { status: 'cancelled', ...summary(item) };
        signal?.throwIfAborted();
        const button = await controls();
        const messages = page.locator(layout.outgoing);
        const before = await messages.count();
        const keys = item.hashes.map((hash) => digest(JSON.stringify([item.recipient, hash])));
        claim(keys);
        item.attempted = true;
        try {
          await button.click({ timeout: 5000 });
          const outgoing = messages.nth(before);
          await outgoing.waitFor({ state: 'attached', timeout: 8000 });
          const hasAttachment = await outgoing.locator('img, video, audio, .document, .Document, [data-attachment]').count();
          const text = await outgoing.innerText({ timeout: 5000 });
          const pending = await outgoing.locator('.sending, .is-sending, .send-error, .is-error').count();
          if (hasAttachment && !pending && (!item.caption || text.includes(item.caption.trim())) &&
              page.url() === url && !await visible(page, layout.preview).count()) {
            draft = null;
            return { status: 'outgoing-visible', ...summary(item) };
          }
        } catch { /* A click may have reached Telegram even when Playwright timed out. */ }
        return { status: 'uncertain', message: 'Проверьте историю Telegram вручную. Повтор заблокирован.', ...summary(item) };
      });
    },
    cancel(owner) {
      return locked(async () => {
        if (!draft || draft.owner !== owner) return { status: 'no-draft' };
        const { url, layout, attempted } = draft;
        if (page.url() !== url) throw new Error('Вернитесь в исходный диалог или закройте вкладку браузера');
        const preview = visible(page, layout.preview);
        if (await preview.count()) {
          const controls = visible(preview, layout.cancel);
          if (await controls.count() === 1) await controls.click({ timeout: 5000 });
          else await page.keyboard.press('Escape');
          await preview.waitFor({ state: 'hidden', timeout: 5000 });
        }
        draft = null;
        return { status: attempted ? 'uncertain' : 'cancelled' };
      });
    },
  };
}

module.exports = { checkedFiles, createAttachmentSession, telegramLayout };
