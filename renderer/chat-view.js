'use strict';

window.WorkspaceChat = (() => {
  const paths = {
    sidebar: 'M3 4h18v16H3z M9 4v16', panel: 'M3 4h18v16H3z M15 4v16',
    plus: 'M12 5v14 M5 12h14', chat: 'M4 5h16v12H9l-5 4z M8 9h8 M8 13h6',
    tasks: 'M8 5h12 M8 12h12 M8 19h12 M3 5l1 1 2-2 M3 12l1 1 2-2 M3 19l1 1 2-2',
    folder: 'M3 6h7l2 2h9v12H3z', memory: 'M5 5h14v14H5z M9 9h6v6H9z M9 2v3 M15 2v3 M9 19v3 M15 19v3',
    tools: 'M14 6l4 4 3-3v5l-4 4-4-1-6 6-4-4 6-6-1-4 4-4h5z',
    send: 'M3 3l18 9-18 9 4-9z M7 12h14',
    agent: 'M5 7h14v13H5z M12 3v4 M8 12h1 M15 12h1 M9 16h6 M2 11v5 M22 11v5',
    cloud: 'M7 18h11a4 4 0 0 0 0-8 6 6 0 0 0-11-2 5 5 0 0 0 0 10z',
    logs: 'M5 3h10l4 4v14H5z M14 3v5h5 M8 12h8 M8 16h8',
    settings: 'M12 8a4 4 0 1 0 0 8 4 4 0 1 0 0-8z M9 3h6l1 3 3 1 2 4-2 2v4l-4 3-3-1-3 1-4-3v-4l-2-2 2-4 3-1z',
    search: 'M10 4a6 6 0 1 0 0 12 6 6 0 1 0 0-12z M14.5 14.5L20 20',
    shield: 'M12 3l8 3v6c0 5-3 8-8 10-5-2-8-5-8-10V6z M8 12l3 3 5-6',
    edit: 'M4 16L16 4l4 4L8 20H4z M13 7l4 4',
    trash: 'M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13 M10 10v6 M14 10v6',
    up: 'M5 12l7-7 7 7 M12 5v15', down: 'M5 12l7 7 7-7 M12 4v15',
    clip: 'M8 14l7-7a3 3 0 0 1 4 4l-9 9a5 5 0 0 1-7-7L13 3 M10 16l7-7',
    play: 'M7 4l14 8-14 8z', stop: 'M5 5h14v14H5z',
    refresh: 'M20 9a8 8 0 1 0 0 7 M20 4v5h-5',
    activity: 'M2 12h5l3-7 4 14 3-7h5',
    copy: 'M8 8h12v12H8z M16 8V4H4v12h4',
  };

  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.6');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', paths[name]);
    svg.append(path);
    return svg;
  }

  function element(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  function safeHttp(value, httpsOnly = false) {
    try {
      const url = new URL(value);
      const allowed = httpsOnly ? url.protocol === 'https:' : ['http:', 'https:'].includes(url.protocol);
      return allowed && !url.username && !url.password ? url.href : null;
    } catch {
      return null;
    }
  }

  const imageData = /^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;
  const md = window.markdownit({ html: false, linkify: true, breaks: true });
  const escape = md.utils.escapeHtml;
  md.validateLink = (value) => !!safeHttp(value) || (value.length <= 1400000 && imageData.test(value));
  // Attach image URLs to a button. A model response cannot trigger a network request.
  md.renderer.rules.image = (tokens, index) => {
    const token = tokens[index];
    const src = token.attrGet('src');
    const alt = escape(token.content || 'Изображение');
    if (src.length <= 1400000 && imageData.test(src)) return '<img loading="lazy" alt="' + alt + '" src="' + src + '">';
    const url = safeHttp(src, true);
    return url ? '<button type="button" data-image="' + escape(url) + '">Загрузить изображение · ' + alt + '</button>' : alt;
  };
  md.renderer.rules.fence = (tokens, index) => {
    const token = tokens[index];
    const lang = (token.info.trim().split(/\s+/, 1)[0] || '').slice(0, 48);
    const highlighted = /^[\w+-]+$/.test(lang) && window.hljs.getLanguage(lang) && token.content.length <= 40000;
    const source = highlighted ? window.hljs.highlight(token.content, { language: lang, ignoreIllegals: true }).value : escape(token.content);
    return '<div class="code"><div class="code-head"><span>' + escape(lang || 'Код') +
      '</span><button type="button" data-copy="code">Копировать</button></div><pre><code class="hljs">' + source + '</code></pre></div>';
  };

  function image(src, alt) {
    if (typeof src !== 'string' || src.length > 1400000 || !imageData.test(src)) return null;
    const node = element('img');
    node.src = src;
    node.alt = alt || 'Изображение';
    node.loading = 'lazy';
    return node;
  }

  function virtualChat(container, notify) {
    const inner = element('div', 'message-inner');
    const top = element('div');
    const items = element('div');
    const bottom = element('div');
    inner.append(top, items, bottom);
    container.append(inner);
    let rows = [];
    let heights = [];
    let offsets = [0];
    const mounted = new Map();
    const expanded = new WeakSet();
    let frame = 0;
    let stick = true;
    const overscan = 500;
    const measure = new ResizeObserver((entries) => {
      const anchor = lower(container.scrollTop);
      const start = offsets[anchor];
      let changed = false;
      for (const { target } of entries) {
        const index = Number(target.dataset.index);
        if (mounted.get(index) !== target) continue;
        const height = target.getBoundingClientRect().height;
        if (height > 0 && Math.abs(height - heights[index]) >= .5) {
          heights[index] = height;
          changed = true;
        }
      }
      if (!changed) return;
      sums();
      layout();
      if (stick) container.scrollTop = container.scrollHeight;
      else if (Number.isFinite(start)) container.scrollTop += offsets[anchor] - start;
    });
    const viewport = new ResizeObserver(() => schedule());
    viewport.observe(container);

    function sums() {
      offsets = [0];
      for (const value of heights) offsets.push(offsets.at(-1) + value);
    }

    function estimate(row) {
      return Math.min(450, 69 + Math.ceil((row.content?.length || 0) / 85) * 22 + (row.reasoning ? 40 : 0));
    }

    function lower(y) {
      let first = 0;
      let last = rows.length;
      while (first < last) {
        const mid = (first + last) >> 1;
        if (offsets[mid + 1] <= y) first = mid + 1;
        else last = mid;
      }
      return first;
    }

    function paint(row, node, index) {
      if (node.version === row.version) return;
      node.version = row.version;
      node.className = 'msg ' + row.role;
      node.dataset.index = index;
      if (!node.firstChild) {
        const heading = element('div', 'msg-head');
        node.author = element('span');
        heading.append(element('span', 'avatar', row.role === 'user' ? 'В' : '✳'), node.author);
        const copy = element('button', 'icon-button');
        copy.type = 'button';
        copy.title = 'Копировать сообщение';
        copy.setAttribute('aria-label', copy.title);
        copy.dataset.copy = 'message';
        copy.append(icon('copy'));
        heading.append(copy);
        node.reasoning = element('details', 'reasoning');
        node.reasoning.open = expanded.has(row);
        node.reasoning.append(element('summary', '', 'Рассуждение'), element('pre'));
        node.body = element('div', 'msg-body' + (row.role === 'assistant' ? ' markdown' : ''));
        node.gallery = element('div', 'message-images');
        node.append(heading, node.reasoning, node.body, node.gallery);
        for (const media of row.attachments || []) {
          const picture = image(media.src, media.name);
          if (picture) node.gallery.append(picture);
        }
        node.gallery.hidden = !node.gallery.childElementCount;
      }
      node.author.textContent = row.role === 'user' ? 'Вы' : row.model || 'LokalAI';
      node.reasoning.hidden = !row.reasoning;
      if (node.reasoning.lastChild.textContent !== (row.reasoning || '')) node.reasoning.lastChild.textContent = row.reasoning || '';
      if (node.rendered !== row.content || node.streaming !== row.streaming) {
        node.rendered = row.content;
        node.streaming = row.streaming;
        if (row.role === 'assistant') {
          if (row.streaming && row.content.length > 16000) {
            // Keep the frame responsive during unusually long replies. Final render restores Markdown.
            node.body.textContent = row.content;
            node.body.style.whiteSpace = 'pre-wrap';
          } else {
            node.body.style.whiteSpace = '';
            node.body.innerHTML = md.render(row.content || '');
          }
        } else node.body.textContent = row.content || '';
      }
    }

    function layout() {
      const height = container.clientHeight;
      if (!height) return;
      const position = stick ? Math.max(0, offsets.at(-1) - height + 36) : container.scrollTop;
      const first = lower(position - overscan);
      const last = Math.min(rows.length, lower(position + height + overscan) + 1);
      for (const [index, node] of mounted) {
        if (index < first || index >= last) {
          measure.unobserve(node);
          node.remove();
          mounted.delete(index);
        }
      }
      top.style.height = offsets[first] + 'px';
      bottom.style.height = (offsets.at(-1) - offsets[last]) + 'px';
      let preceding = null;
      for (let index = first; index < last; index++) {
        let node = mounted.get(index);
        if (!node) {
          node = element('article');
          mounted.set(index, node);
          items.insertBefore(node, preceding ? preceding.nextSibling : items.firstChild);
          measure.observe(node);
        }
        paint(rows[index], node, index);
        preceding = node;
      }
    }

    function schedule() {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        layout();
        if (stick) container.scrollTop = container.scrollHeight;
      });
    }

    container.addEventListener('scroll', () => {
      stick = container.scrollHeight - container.scrollTop - container.clientHeight < 45;
      schedule();
    }, { passive: true });
    items.addEventListener('toggle', (e) => {
      if (!e.target.matches('details.reasoning')) return;
      const row = rows[Number(e.target.closest('.msg')?.dataset.index)];
      if (row) e.target.open ? expanded.add(row) : expanded.delete(row);
    }, true);
    items.addEventListener('click', async (e) => {
      const click = e.target.closest('[data-copy], [data-image], a');
      if (!click) return;
      if (click.matches('a')) {
        e.preventDefault();
        const url = safeHttp(click.getAttribute('href'));
        if (url) window.api.invoke('workspace:link', url).catch(() => notify('Не удалось открыть ссылку'));
        return;
      }
      if (click.dataset.image) {
        const url = safeHttp(click.dataset.image, true);
        if (url) {
          const preview = element('img');
          preview.alt = click.textContent;
          preview.referrerPolicy = 'no-referrer';
          preview.src = url;
          click.replaceWith(preview);
        }
        return;
      }
      if (click.dataset.copy) {
        const row = rows[Number(click.closest('.msg')?.dataset.index)];
        const text = click.dataset.copy === 'code' ? click.closest('.code').querySelector('code').textContent : row?.content;
        try {
          await navigator.clipboard.writeText(text || '');
          notify('Скопировано');
        } catch {
          notify('Не удалось скопировать');
        }
      }
    });
    return {
      replace(next) {
        for (const node of mounted.values()) measure.unobserve(node);
        mounted.clear();
        items.replaceChildren();
        rows = next;
        heights = next.map(estimate);
        sums();
        stick = true;
        schedule();
      },
      append(row) {
        rows.push(row);
        heights.push(estimate(row));
        offsets.push(offsets.at(-1) + heights.at(-1));
        schedule();
      },
      discardLast(row) {
        const index = rows.length - 1;
        if (index < 0 || rows[index] !== row) return;
        const node = mounted.get(index);
        if (node) {
          measure.unobserve(node);
          node.remove();
          mounted.delete(index);
        }
        expanded.delete(row);
        rows.pop();
        heights.pop();
        offsets.pop();
        schedule();
      },
      update(row, values) {
        if (row.streaming && values.streaming === false) {
          expanded.delete(row);
          const node = mounted.get(rows.lastIndexOf(row));
          if (node) node.reasoning.open = false;
        }
        Object.assign(row, values);
        row.version++;
        schedule();
      },
      jump(toEnd) {
        stick = toEnd;
        if (!toEnd) container.scrollTop = 0;
        schedule();
      },
      destroy() {
        cancelAnimationFrame(frame);
        measure.disconnect();
        viewport.disconnect();
      },
    };
  }
  const reportMarkdown = window.markdownit({ html: false, linkify: true });
  reportMarkdown.validateLink = (value) => !!safeHttp(value);
  reportMarkdown.renderer.rules.image = (tokens, index) => escape(tokens[index].content);
  function renderReport(node, content) {
    node.innerHTML = reportMarkdown.render(content);
    node.addEventListener('click', (event) => {
      const link = event.target.closest('a');
      if (!link) return;
      event.preventDefault();
      const url = safeHttp(link.getAttribute('href'));
      if (url) window.api.invoke('workspace:link', url).catch(() => {});
    });
  }
  return { element, icon, image, virtualChat, renderReport };
})();
