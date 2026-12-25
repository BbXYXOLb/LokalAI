'use strict';

window.TaskProgress = (() => {
  const statuses = {
    answered: 'Агент ответил без проверенного плана',
    planning: 'Составляется план', pending: 'Ожидает', running: 'Выполняется',
    skipped: 'Пропущен · выбран запасной способ', done: 'Завершён', verifying: 'Проверяется', error: 'Ошибка', retrying: 'Повторная попытка',
    blocked: 'Заблокирован', paused: 'Приостановлен', skipped: 'Пропущен',
    cancelled: 'Отменён', approval: 'Требуется подтверждение',
  };
  const actions = {
    preparing: 'Подготовка запроса', generation: 'Модель генерирует ответ', analysis: 'Анализ результата', tool: 'Выполняется инструмент',
    build: 'Ожидание сборки или тестов', external: 'Ожидание внешней модели', approval: 'Ожидание подтверждения',
    retry: 'Повторная попытка', emulator: 'Ожидание Android Emulator',
    'model-error': 'Ошибка запроса к модели', continuation: 'Планирование после обследования', verification: 'Проверяются критерии',
  };
  const checks = {
    exists: 'Файл существует', changed: 'Файл изменён', contains: 'Проверка содержимого',
    discovery: 'Рабочая директория обследована', json: 'Проверка JSON', javascript: 'Проверка JavaScript', advice: 'Получена рекомендация', test: 'Тесты',
  };

  function node(tag, label, className) {
    const item = document.createElement(tag);
    if (label != null) item.textContent = label;
    if (className) item.className = className;
    return item;
  }

  function clock(ms) {
    const seconds = Math.floor(ms / 1000);
    return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
      .map((part) => String(part).padStart(2, '0')).join(':');
  }

  function action(activity) {
    if (!activity) return '';
    return [actions[activity.kind], activity.name].filter(Boolean).join(' · ');
  }

  function meter(percent) {
    const bar = node('progress');
    bar.max = 100;
    bar.setAttribute('aria-label', 'Прогресс задачи');
    if (percent != null) bar.value = percent;
    return bar;
  }

  function compact(progress, showTitle = false) {
    const box = node('div', null, 'task-progress-meter');
    const active = progress.stages.find(s => s.activity?.kind === 'approval') ||
      progress.stages.find(s => s.activity || ['running', 'verifying', 'retrying'].includes(s.status));
    const operation = progress.activity?.kind === 'approval' ? progress.activity : active?.activity || progress.activity;
    box.append(node('span', [showTitle && progress.title?.slice(0, 120),
      progress.lane === 'chat' && progress.status === 'answered' ? 'Ответ получен' : statuses[progress.status],
      progress.waiting && !operation && statuses.approval,
      active?.title, action(operation), progress.workspaceWarning, progress.percent != null && progress.percent + '%'].filter(Boolean).join(' · ')));
    if (progress.percent != null) box.append(meter(progress.percent));
    return box;
  }

  function stageDetails(stage, index, stages, opened) {
    const detail = node('details');
    detail.dataset.stage = stage.id;
    detail.open = opened.has(stage.id);
    detail.append(node('summary', (index + 1) + '/' + stages.length + ' · ' + stage.title + ' · ' +
      stage.percent + '% · ' + statuses[stage.status], 'progress-status-' + stage.status));
    detail.append(meter(stage.percent), node('p', stage.description));
    const operation = action(stage.activity);
    if (operation) detail.append(node('p', operation));
    if (stage.dependencies.length) detail.append(node('p', 'После ' + stage.dependencies.map((id) =>
      stages.find((item) => item.id === id)?.title || id).join(', ')));
    if (stage.startedAt) detail.append(node('p', 'Начало · ' + new Date(stage.startedAt).toLocaleString('ru-RU')));
    if (stage.completedAt) detail.append(node('p', 'Завершение · ' + new Date(stage.completedAt).toLocaleString('ru-RU')));
    if (stage.retries) detail.append(node('p', 'Повторы · ' + stage.retries));
    if (stage.error) detail.append(node('p', stage.error, 'progress-status-error'));
    if (stage.result) detail.append(node('p', 'Подтверждённые файлы · ' + stage.result.files));
    const list = node('ul');
    for (const criterion of stage.criteria) {
      list.append(node('li', [criterion.confirmed ? '✓' : '○', checks[criterion.type], criterion.path].filter(Boolean).join(' ')));
    }
    detail.append(list);
    return detail;
  }

  function panel(root, progress, openPlan, controls) {
    if (!progress) {
      root.replaceChildren(node('p', 'Здесь появится прогресс проектной задачи.', 'muted'));
      return;
    }
    const opened = new Set([...root.querySelectorAll('details[open]')].map((item) => item.dataset.stage));
    const base = compact(progress);
    if (progress.percent != null) base.prepend(node('strong', progress.percent + '%', 'task-progress-number'));
    const active = progress.stages.filter(({ activity }) => activity);
    if (active.length) {
      for (const stage of active) {
        base.append(node('p', (progress.stages.indexOf(stage) + 1) + '/' + progress.stages.length + ' · ' +
          stage.title + ' · ' + action(stage.activity)));
      }
    } else if (progress.activity) base.append(node('p', action(progress.activity)));
    if (progress.escalationDecisions?.length) {
      const item = node('details');
      item.dataset.stage = 'escalation-decisions';
      item.open = opened.has(item.dataset.stage);
      item.append(node('summary','Эскалация · ' + progress.escalationDecisions.at(-1).status));
      for (const e of progress.escalationDecisions.slice().reverse()) {
        item.append(node('p',[e.task || 'План',e.mode,e.provider,e.reason,e.status].filter(Boolean).join(' · ')));
      }
      base.append(item);
    }
    if (progress.consultations?.length) {
      const active = progress.consultations.filter(e=>e.sent && e.level && e.level !== 'advice' &&
        !e.failed && !e.closed && progress.status === 'running' &&
        !progress.consultations.some(newer=>newer.task === e.task && newer.sent && newer.at > e.at));
      base.append(node('p','Исполнитель · ' + (active.map(e=>e.provider+' / '+e.model).join(', ') || progress.localExecutor || 'локальная модель')));
    }
    for (const entry of (progress.consultations || []).slice(-5).reverse()) {
      const item = node('details');
      item.dataset.stage = 'consult-' + entry.at;
      item.open = opened.has(item.dataset.stage);
      const role = {repair:'Исправление вызова',execute:'Внешнее исполнение'}[entry.level] || 'Консультация';
      item.append(node('summary', role + ' · ' + entry.reason + ' · ' + entry.status));
      if (entry.tool) item.append(node('p', entry.tool + ' · ' + (entry.result?.code || entry.status)));
      if (entry.budget?.caps) item.append(node('p','Бюджет ответа '+entry.budget.output+' · '+Object.entries(entry.budget.caps).map(([k,v])=>k+' '+v).join(' · ')));
      if (entry.outcome) item.append(node('p',entry.outcome));
      if (entry.closed) item.append(node('p','Возврат управления · ' + entry.closed));
      item.append(node('p', (entry.task || 'План') + ' · ' + entry.provider + ' · ' + (entry.model || '—') +
        ' · токенов ' + (entry.tokens ?? 'нет данных')));
      if (entry.price) item.append(node('p','Оценка расходов · ' +
        ((entry.tokens ?? entry.reserve) * entry.price / 1e6).toFixed(6)));
      if (entry.repair) item.append(node('p', entry.repair.name + ' · ' +
        (entry.repair.executed ? 'Вызов выполнен' : 'Исполнение не подтверждено') + ' · ' + entry.repair.code));
      if (entry.recommendation) item.append(node('p', entry.recommendation));
      base.append(item);
    }
    const total = progress.total ?? progress.stages.length;
    if (total) base.append(node('p', 'Завершено ' + progress.completed + ' · Осталось ' + (total - progress.completed)));
    else if (progress.stages.length) base.append(node('p', 'Обследование · основные этапы ещё не определены'));
    if (progress.startedAt) {
      const elapsed = node('p', 'В работе ' + clock(progress.elapsedMs));
      if (['running', 'planning'].includes(progress.status)) {
        elapsed.dataset.elapsed = progress.elapsedMs;
        elapsed.dataset.stamp = performance.now();
      }
      base.append(elapsed);
    }
    const times = progress.stages.filter((stage) => stage.startedAt && stage.completedAt);
    const remaining = progress.stages.filter((stage) => !['done', 'skipped'].includes(stage.status));
    if (progress.status === 'running' && times.length >= 3 && remaining.length &&
        progress.stages.slice(1).every((stage, index) => stage.dependencies.includes(progress.stages[index].id))) {
      const rate = times.reduce((sum, stage) => sum + stage.completedAt - stage.startedAt, 0) /
        times.reduce((sum, stage) => sum + stage.weight, 0);
      base.append(node('p', 'Осталось примерно ' + clock(rate * remaining.reduce((sum, stage) => sum + stage.weight, 0))));
    }
    base.append(node('p', 'Шаги модели ' + progress.steps + ' · Инструменты ' + progress.calls + ' · Повторы ' + progress.retries));
    if (progress.lastActivityAt) {
      const last = node('p', 'Последняя активность · ' + new Date(progress.lastActivityAt).toLocaleTimeString('ru-RU'));
      if (['running', 'planning'].includes(progress.status)) last.dataset.lastActivity = progress.lastActivityAt;
      base.append(last);
    }
    if (progress.integration?.status === 'verifying') base.append(node('p', 'Итоговая интеграционная проверка'));
    if (progress.integration?.error) base.append(node('p', progress.integration.error, 'progress-status-error'));
    if (progress.revision) base.append(node('p', progress.revision));
    const stages = node('details');
    stages.dataset.stage = 'plan';
    stages.open = opened.has('plan');
    stages.append(node('summary', 'Этапы и проверки'),
      ...progress.stages.map((stage, index) => stageDetails(stage, index, progress.stages, opened)));
    const button = node('button', 'Открыть план проекта');
    button.onclick = openPlan;
    const elements = [base];
    const blocked = progress.stages.filter(({ blocker }) => blocker);
    if (progress.integration?.blocker) blocked.push({ title: 'Итоговая проверка', blocker: progress.integration.blocker });
    if ((blocked.length || progress.readinessResolved) && controls) {
      const box = node('section', null, 'task-blockers');
      box.append(node('h3', blocked.length ? 'Требуется действие пользователя' : 'Можно продолжить выполнение'));
      for (const { id, title, blocker } of blocked) {
        const card = node('article');
        card.append(node('strong', title), node('p', blocker.reason));
        if (blocker.component) card.append(node('p', 'Компонент · ' + blocker.component));
        if (blocker.permission) card.append(node('p', 'Разрешение · ' + blocker.permission));
        card.append(node('p', blocker.action));
        const settings = node('button', 'Открыть настройку');
        settings.onclick = () => controls.navigate(blocker.settings);
        card.append(settings);
        if (id && !['running', 'planning'].includes(progress.status)) {
          const retry = node('button', 'Разблокировать этап для повторного запуска');
          retry.onclick = () => controls.retry(id);
          card.append(retry);
        }
        box.append(card);
      }
      if (!['running', 'planning'].includes(progress.status)) {
        const check = node('button', 'Повторить проверку готовности');
        check.onclick = controls.check;
        const resume = node('button', 'Продолжить с контрольной точки');
        resume.onclick = controls.resume;
        box.append(check, resume);
      }
      elements.push(box);
    }
    if (progress.stages.length) elements.push(stages);
    if (openPlan && progress.lane !== 'chat') elements.push(button);
    if (progress.errors.length) {
      const errors = node('details');
      errors.dataset.stage = 'errors';
      errors.open = opened.has('errors');
      errors.append(node('summary', 'История ошибок'), ...progress.errors.map((error) =>
        node('p', typeof error === 'string' ? error : error.error)));
      elements.push(errors);
    }
    root.replaceChildren(...elements);
  }

  function tick(root) {
    const elapsed = root.querySelector('[data-elapsed]');
    if (elapsed) elapsed.textContent = 'В работе ' +
      clock(Number(elapsed.dataset.elapsed) + performance.now() - Number(elapsed.dataset.stamp));
    const last = root.querySelector('[data-last-activity]');
    if (last) {
      const timestamp = Number(last.dataset.lastActivity);
      const silence = Date.now() - timestamp;
      last.textContent = 'Последняя активность · ' + new Date(timestamp).toLocaleTimeString('ru-RU') +
        (silence >= 60000 ? ' · без новых событий ' + clock(silence) : '');
    }
  }

  return { compact, panel, tick };
})();
