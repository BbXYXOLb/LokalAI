'use strict';

window.WorkspaceTelemetry = (() => {
  const { element, image } = window.WorkspaceChat;
  const $ = (selector) => document.querySelector(selector);
  const format = new Intl.NumberFormat('ru', { maximumFractionDigits: 1 });
  const number = (value) => Number.isFinite(value) && value >= 0;
  const fmt = (value, unit = '') => number(value) ? format.format(value) + unit : '—';
  const bytes = (value) => fmt(number(value) ? value / 2 ** 30 : null, ' ГиБ');
  const seconds = (value) => fmt(number(value) ? value / 1000 : null, ' с');
  const states = { running: 'Выполняется', approval: 'Ожидает подтверждения', done: 'Готово', denied: 'Отклонено', error: 'Ошибка', stopped: 'Остановлено' };

  function metrics(target, rows) {
    target.replaceChildren(...rows.flatMap(([label, value]) => [element('dt', '', label), element('dd', '', value)]));
  }

  function createTelemetry() {
    let selected = 'activity';
    let engine = {};
    let journal = [];
    let journalIndex = new Map();
    let shown = 60;
    let selectedRows = new Map();
    let openRows = new Set();
    let task = {};
    let current = null;
    let live = null;
    let history = [];
    let active = false;
    let taskStarted = 0;
    let archived = false;
    let pending = 0;
    let lastHost = 0;
    let host = [];
    let hostWarnings = [];
    const metricsConfig = [
      { id: 'cpu', label: 'CPU', get: (s) => s.host?.cpu, show: (s) => fmt(s.host?.cpu, ' %'), cap: 100 },
      { id: 'ram', label: 'RAM', get: (s) => ratio(s.host?.ram), show: (s) => memory(s.host?.ram), cap: 100 },
      { id: 'commit', label: 'Виртуальная память Windows', get: (s) => ratio(s.host?.windows), show: (s) => memory(s.host?.windows), cap: 100 },
      { id: 'gpu', label: 'Загрузка GPU', get: (s) => s.gpu?.utilPct, show: (s) => fmt(s.gpu?.utilPct, ' %'), cap: 100 },
      { id: 'vram', label: 'VRAM', get: (s) => ratio({ used: s.gpu?.memoryUsedMiB, total: s.gpu?.memoryTotalMiB }),
        show: (s) => fmt(s.gpu?.memoryUsedMiB, ' / ') + (number(s.gpu?.memoryTotalMiB) ? fmt(s.gpu.memoryTotalMiB, ' МиБ') : ''), cap: 100 },
      { id: 'temp', label: 'Температура GPU', get: (s) => s.gpu?.tempC, show: (s) => fmt(s.gpu?.tempC, ' °C'), cap: 100 },
      { id: 'power', label: 'Мощность GPU', get: (s) => s.gpu?.powerW, show: (s) => fmt(s.gpu?.powerW, ' Вт') },
    ];

    function memory(value) {
      return number(value?.used) && number(value?.total) ? bytes(value.used) + ' / ' + bytes(value.total) : '—';
    }

    function ratio(value) {
      return number(value?.used) && value.total > 0 ? 100 * value.used / value.total : null;
    }

    const chartNodes = metricsConfig.map((entry) => {
      const card = element('article', 'host-card card');
      const heading = element('h4', '', entry.label);
      const value = element('span', '', '—');
      const chart = element('canvas');
      chart.width = 500;
      chart.height = 70;
      chart.setAttribute('aria-label', entry.label + ' за последние три минуты');
      chart.setAttribute('role', 'img');
      heading.append(value);
      card.append(heading, chart);
      $('#host-chart-list').append(card);
      return { entry, value, chart };
    });

    function drawHost() {
      const latest = host.at(-1);
      if (!latest) return;
      $('#resource-warning').hidden = !hostWarnings.length;
      $('#resource-warning').textContent = hostWarnings.join(' · ');
      for (const { entry, value, chart } of chartNodes) {
        value.textContent = entry.show(latest);
        const ctx = chart.getContext('2d');
        const { width, height } = chart;
        ctx.clearRect(0, 0, width, height);
        ctx.strokeStyle = '#323b47';
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (const y of [1, height / 2, height - 2]) {
          ctx.moveTo(0, y);
          ctx.lineTo(width, y);
        }
        ctx.stroke();
        const max = entry.cap || Math.max(1, ...host.map((sample) => entry.get(sample)).filter(number));
        let penDown = false;
        ctx.beginPath();
        ctx.strokeStyle = '#83e4c6';
        ctx.lineWidth = 2.8;
        for (const sample of host) {
          const metric = entry.get(sample);
          if (!number(metric)) {
            penDown = false;
            continue;
          }
          const x = width * (1 - (latest.ts - sample.ts) / 180000);
          const y = height - 2 - Math.max(0, Math.min(1, metric / max)) * (height - 4);
          if (penDown) ctx.lineTo(x, y);
          else ctx.moveTo(x, y);
          penDown = true;
        }
        ctx.stroke();
      }
    }

    function renderModel() {
      const entry = current?.metrics || {};
      const measured = { ...entry };
      if (current?.state === 'running' && live) {
        for (const [key, value] of Object.entries(live)) if (number(value)) measured[key] = value;
      }
      const capacity = number(measured.context) && measured.context > 0 ? measured.context : archived ? null : engine.slotContext;
      const used = number(measured.occupied) ? measured.occupied : null;
      const remaining = number(capacity) && number(used) ? Math.max(0, capacity - used) : null;
      const bar = $('#context-bar');
      bar.hidden = !number(capacity) || !number(used) || capacity === 0;
      if (!bar.hidden) {
        bar.max = capacity;
        bar.value = used;
      }
      metrics($('#context-metrics'), [
        ['Занято в контексте', fmt(used)],
        ['Токены последнего запроса', fmt(measured.requestTokens)],
        ['Размер слота', fmt(capacity)],
        ['Свободно в слоте', fmt(remaining)],
        ['Резерв генерации', fmt(measured.reserve)],
        ['Лимит ответа', fmt(measured.outputLimit ?? measured.reserve)],
        ...(measured.budgetCaps ? [['Ограничения ответа',Object.entries(measured.budgetCaps).map(([k,v])=>k+' '+fmt(v)).join(' · ')]] : []),
        ['Входные токены', fmt(measured.prompt)],
        ['Из prompt cache', fmt(measured.cached)],
      ]);
      const sampled = history.filter((m) => number(m.generated) && m.generationMs > 0);
      const average = sampled.length ? 1000 * sampled.reduce((a, m) => a + m.generated, 0) / sampled.reduce((a, m) => a + m.generationMs, 0) : null;
      metrics($('#speed-metrics'), [
        ['Сейчас', fmt(current?.state === 'running' ? live?.generationRate : null, ' ток/с')],
        ['Средняя за вызовы', fmt(average, ' ток/с')],
        ['Последний вызов', fmt(entry.generationRate, ' ток/с')],
        ['Обработка промпта', fmt(measured.promptRate, ' ток/с')],
        ['TTFT', fmt(measured.ttft, ' мс')],
      ]);
      const observed = history.filter((m) => number(m.total));
      const total = task.total ?? (observed.length ? observed.reduce((a, m) => a + m.total, 0) : null);
      metrics($('#task-metrics'), [
        ['Всего токенов', fmt(total) + (number(total) && (active || task.partialUsage) ? ' · учтено' : '')],
        ['Время', active ? seconds(Date.now() - taskStarted) : seconds(task.ms)],
      ]);
    }

    function eventTitle(item) {
      if (item.kind === 'diagnostic') return 'Диагностика · ' + item.name;
      if (item.kind === 'tool') return [item.name || 'Инструмент', item.provider].filter(Boolean).join(' · ');
      if (item.kind === 'model') return item.summary ? 'Суммаризация' : 'Запрос к модели' + (item.step ? ' №' + item.step : '');
      if (item.kind === 'compression') return 'Сжатие контекста';
      if (item.kind === 'retry') return 'Повтор запроса' + (number(item.attempt) ? ' ' + item.attempt : '');
      if (item.kind === 'limit') return 'Увеличен лимит шагов';
      if (item.kind === 'plan') return 'План выполнения';
      if (item.kind === 'catalog') return 'Доступные инструменты · ' + (item.names?.length ?? '—');
      if (item.kind === 'catalog-wire') return 'Инструменты запроса · ' + (item.adapter || 'API') + ' · ' + (item.names?.length ?? '—');
      if (item.kind === 'strategy-recovery') return 'Смена стратегии';
      return item.name || item.kind || 'Событие без метаданных';
    }

    function updateCard(node, item) {
      node.entry = item;
      node.dataset.state = item.state || '';
      const status = [states[item.state], seconds(item.ms ?? item.metrics?.ms)].filter((x) => x && x !== '—').join(' · ');
      node.summary.replaceChildren(element('strong', '', eventTitle(item)), element('span', 'state', status));
      if (node.open) drawDetails(node, item);
    }

    function drawDetails(node, item) {
      const body = node.body;
      body.replaceChildren();
      if (Array.isArray(item.names)) body.append(element('pre', '', item.names.join(', ')));
      if (item.description) body.append(element('p', 'muted', item.description));
      if (item.at) body.append(element('p', 'muted', new Date(item.at).toLocaleTimeString('ru')));
      if (item.kind === 'compression') body.append(element('p', '', fmt(item.before) + ' → ' + fmt(item.after) + ' токенов (оценка)'));
      if (item.kind === 'limit') body.append(element('p', '', fmt(item.from) + ' → ' + fmt(item.limit)));
      if (item.kind === 'model' && item.metrics) {
        body.append(element('p', 'muted', 'Вход · ' + fmt(item.metrics.prompt) + ' · Выход · ' + fmt(item.metrics.completion) +
          ' / ' + fmt(item.metrics.outputLimit) + (item.metrics.cut ? ' · обрыв по лимиту ответа' : '') +
          (item.metrics.budgetRetry ? ' · повтор после ' + item.metrics.budgetRetry.from +
            (item.metrics.budgetRetry.mode === 'split' ? ' · по частям' : ' · увеличен бюджет') : '')));
      }
      for (const [label, text] of [['Параметры', item.args], ['Результат', item.result], ['Промежуточный результат', item.intermediate], ['Ошибка', item.error], ['План', item.plan]]) {
        if (text) body.append(element('span', 'detail-title', label), element('pre', '', text));
      }
      const preview = image(item.image, 'Скриншот инструмента');
      if (preview) body.append(preview);
    }

    function drawActivity() {
      const list = $('#activity-list');
      const slice = journal.slice(-shown);
      const keys = new Set(slice.map((item) => item.key));
      for (const [key, node] of selectedRows) {
        if (!keys.has(key)) {
          node.remove();
          selectedRows.delete(key);
        }
      }
      list.querySelector(':scope > p')?.remove();
      list.querySelector('[data-older]')?.remove();
      if (!slice.length) list.append(element('p', 'muted', 'Действия появятся после запуска задачи.'));
      if (journal.length > shown) {
        const button = element('button', 'text-button', 'Показать более ранние действия');
        button.dataset.older = 'true';
        list.prepend(button);
      }
      let previous = list.querySelector('[data-older]');
      for (const item of slice) {
        let node = selectedRows.get(item.key);
        if (!node) {
          node = element('details', 'event');
          node.dataset.key = item.key;
          node.summary = element('summary');
          node.body = element('div');
          node.append(node.summary, node.body);
          node.open = openRows.has(item.key);
          selectedRows.set(item.key, node);
        }
        if (node !== (previous ? previous.nextSibling : list.firstChild)) {
          list.insertBefore(node, previous ? previous.nextSibling : list.firstChild);
        }
        if (node.entry !== item) updateCard(node, item);
        previous = node;
      }
      const progress = current && current.step ? fmt(current.step) + (number(current.limit) ? ' / ' + fmt(current.limit) : '') : '—';
      $('#agent-progress').textContent = progress;
    }

    function draw() {
      if ($('#inspector').hidden) return;
      if (selected === 'activity') drawActivity();
      else if (selected === 'model') renderModel();
      else if (selected === 'host') drawHost();
    }

    function schedule() {
      if (!pending) pending = requestAnimationFrame(() => {
        pending = 0;
        draw();
      });
    }

    function ingest(entry, prefix, latest) {
      const key = prefix + ':' + (entry.id ?? entry.seq);
      const index = journalIndex.get(key);
      const incoming = { ...entry, key };
      if (index == null) {
        journalIndex.set(key, journal.length);
        journal.push(incoming);
      } else {
        journal[index] = { ...journal[index], ...incoming };
      }
      if (latest && entry.kind === 'model') {
        current = incoming;
        live = null;
        if (entry.state === 'done' || entry.state === 'stopped') history.push(entry.metrics || {});
      }
      if (latest && entry.kind === 'limit' && current) current = { ...current, limit: entry.limit };
    }

    function oldEvents(message) {
      return (message.meta?.agent?.steps || []).map((step, i) => ({
        kind: step.kind === 'tool' ? 'tool' : 'model', seq: i, state: step.ok ? 'done' : 'error',
        name: step.name, result: step.summary, error: step.error, ms: step.ms, limit: step.limit,
      }));
    }

    $('#activity-list').addEventListener('click', (e) => {
      if (!e.target.closest('[data-older]')) return;
      shown += 60;
      drawActivity();
    });
    $('#activity-list').addEventListener('toggle', (e) => {
      const node = e.target;
      if (!node.matches('details.event') || !node.isConnected) return;
      if (node.open) {
        openRows.add(node.dataset.key);
        drawDetails(node, node.entry);
      } else openRows.delete(node.dataset.key);
    }, true);

    let prefix = 0;
    return {
      select(tab) {
        selected = tab;
        for (const button of document.querySelectorAll('[data-inspect]')) {
          button.setAttribute('aria-pressed', String(button.dataset.inspect === tab));
          $('#inspect-' + button.dataset.inspect).hidden = button.dataset.inspect !== tab;
        }
        schedule();
      },
      load(messages, delegationEvents = []) {
        journal = [];
        journalIndex = new Map();
        selectedRows = new Map();
        openRows = new Set();
        $('#activity-list').replaceChildren();
        shown = 60;
        current = null;
        live = null;
        task = {};
        history = [];
        active = false;
        archived = true;
        const turns = messages.filter((message) => message.role === 'assistant' && (message.meta || message.usage));
        turns.forEach((message, i) => {
          const work = message.meta?.workspace;
          const latest = i === turns.length - 1;
          if (work) {
            for (const entry of work.journal) ingest(entry, 'history-' + i, latest);
            if (latest) task = work;
          } else {
            for (const entry of oldEvents(message)) ingest(entry, 'history-' + i, false);
            if (latest) {
              task = { total: message.usage?.total_tokens, ms: message.meta?.timing?.ms };
              if (!message.meta?.agent && message.usage) {
                current = { state: 'done', metrics: { prompt: message.usage.prompt_tokens, completion: message.usage.completion_tokens, ttft: message.meta?.timing?.ttft } };
              }
            }
          }
        });
        for (const entry of delegationEvents) ingest(entry, 'delegation', false);
        schedule();
      },
      begin() {
        prefix++;
        history = [];
        task = {};
        active = true;
        archived = false;
        taskStarted = Date.now();
        current = null;
        live = null;
        schedule();
      },
      ingest(entry) {
        ingest(entry, 'live-' + prefix, true);
        schedule();
      },
      diagnostic(report) {
        ingest({ kind: 'diagnostic', id: report.id || 'ipc', state: 'error', name: report.component, at: report.at,
          error: report.message, result: JSON.stringify(report, null, 2) }, 'diagnostic', false);
        schedule();
      },
      delegation(entry) {
        ingest(entry, 'delegation', false);
        schedule();
      },
      metrics(id, sample) {
        if (current?.id !== id || current?.state !== 'running') return;
        live = sample;
        schedule();
      },
      finish(result) {
        task = result?.workspace || { ms: result?.timing?.ms, total: result?.usage?.total_tokens };
        active = false;
        live = null;
        schedule();
      },
      engine(next) {
        if (!next) return;
        engine = next;
        $('#status-dot').classList.toggle('ok', Boolean(engine.running && engine.modelLoaded));
        $('#engine-state').textContent = (engine.modelLoaded && engine.phase === 'Ошибка' ? null : engine.phase) || (engine.code === 'ENGINE_AUTH_REQUIRED' ? 'Ошибка авторизации API' : engine.busy ? 'Выполняется запрос' :
          engine.running ? (engine.modelLoaded ? (engine.mode === 'wsl' && !engine.owned ? 'Модель готова · внешний WSL' : 'Модель готова') : engine.loading ? 'Модель загружается' : 'Сервер отвечает · модель не готова') : 'Модель не запущена');
        $('#model-name').textContent = engine.model || 'Модель не загружена';
        if (engine.host && engine.port) $('#provider-endpoint').textContent = engine.host + ':' + engine.port;
        schedule();
      },
      host(snap) {
        if (snap.ts - lastHost < 900) return;
        lastHost = snap.ts;
        host.push(snap);
        while (host.length > 181 || (host[0] && snap.ts - host[0].ts > 180000)) host.shift();
        hostWarnings = [];
        if (ratio(snap.host?.ram) >= 90) hostWarnings.push('Мало свободной RAM');
        if (ratio(snap.host?.windows) >= 90) hostWarnings.push('Почти исчерпан лимит выделения Windows');
        if (ratio({ used: snap.gpu?.memoryUsedMiB, total: snap.gpu?.memoryTotalMiB }) >= 95) hostWarnings.push('Мало свободной VRAM');
        if (snap.gpu?.tempC >= 85) hostWarnings.push('Высокая температура GPU');
        schedule();
      },
      reveal: schedule,
      destroy() {
        cancelAnimationFrame(pending);
      },
    };
  }

  return { createTelemetry };
})();
