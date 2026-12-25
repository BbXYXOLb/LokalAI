'use strict';

const $ = (selector) => document.querySelector(selector);
const { element, icon, virtualChat } = window.WorkspaceChat;
let noticeTimer;
function notify(text) {
  const target = $('#notification');
  target.textContent = text;
  target.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { target.hidden = true; }, 4200);
}

for (const node of document.querySelectorAll('[data-icon]')) node.prepend(icon(node.dataset.icon));
const chat = virtualChat($('#messages'), notify);
const telemetry = window.WorkspaceTelemetry.createTelemetry();
const invoke = (channel, payload) => window.api.invoke(channel, payload);
const subscriptions = [];
function subscribe(channel, handler) {
  subscriptions.push(window.api.on(channel, handler));
}

let rows = [];
let messages = [];
let conversation = null;
let conversationList = [];
let activeTurn = null;
let switching = true;
let resumable = false;
let remote = false;
let remoteReadOnly = true;
let remoteChatUrl = '';
let attachments = [];
let readingFiles = false;
let shiftBusy = false;
let testingProvider = false;

function currentTitle() {
  return conversationList.find((item) => item.id === conversation)?.title || 'Новый диалог';
}

function status(text) {
  $('#chat-meta').textContent = text || '';
}

let directoryState;
function syncControls() {
  projectControls();
  const busy = !!activeTurn || switching;
  const locked = remote && remoteReadOnly;
  const lanChat = !!remoteChatUrl && !remote;
  const label = $('#remote-chat-label');
  label.hidden = !lanChat;
  label.textContent = lanChat ? 'Remote control · ' + remoteChatUrl : '';
  $('#btn-send').hidden = !!activeTurn;
  $('#btn-send').disabled = busy || locked || readingFiles;
  $('#btn-abort').hidden = !activeTurn;
  $('#btn-abort').disabled = activeTurn?.stopping ?? true;
  $('#btn-continue').hidden = busy || locked || lanChat || !resumable;
  $('#attach').disabled = busy || remote || lanChat || readingFiles;
  $('#input').disabled = locked || switching;
  $('#input').placeholder = locked ? 'Диалог Telegram доступен для просмотра' : 'Напишите сообщение…';
  $('#btn-conv-new').disabled = busy;
  $('#conv-rename').disabled = busy || !conversation;
  $('#conv-remove').disabled = busy || !conversation;
  $('#chat-empty').hidden = !!rows.length || locked;
  for (const button of document.querySelectorAll('#conv-list button')) button.disabled = busy;
}

function row(role, content, values = {}) {
  return { role, content: content || '', version: 0, ...values };
}

function appendMessage(message) {
  chat.append(message);
  syncControls();
}

function showAttachmentList() {
  const list = $('#attachments');
  list.replaceChildren(...attachments.map((file, i) => {
    const button = element('button', '', file.name + (file.src ? ' · предпросмотр' : '') + ' ×');
    button.dataset.removeFile = i;
    button.setAttribute('aria-label', 'Убрать ' + file.name);
    return button;
  }));
  list.hidden = !attachments.length;
}

function displayHistory(data) {
  voiceTurn = false;
  const history = data.messages || data.history || [];
  conversation = data.current ?? data.convId;
  remote = !!data.remote;
  resumable = !!data.resumable;
  attachments = [];
  showAttachmentList();
  $('#input').value = '';
  failedSubmission = null;
  try { $('#input').value = localStorage.getItem(draftKey(conversation)) || ''; } catch { /* Optional draft storage. */ }
  updateMessageSize();
  const chatHistory = history.filter((m) => m.role === 'user' || m.role === 'assistant');
  rows = chatHistory.flatMap((m) => {
    const intermediate = m.role === 'assistant' && Array.isArray(m.meta?.intermediateReplies)
      ? m.meta.intermediateReplies.map(({ content, reasoning }) => row('assistant', content, { reasoning, model: m.meta?.model }))
      : [];
    if (!intermediate.length || m.content || m.reasoning) {
      intermediate.push(row(m.role, m.content, { reasoning: m.reasoning, attachments: m.meta?.attachments, model: m.meta?.model }));
    }
    return intermediate;
  });
  messages = chatHistory.filter((m) => m.content).map(({ role, content }) => ({ role, content }));
  chat.replace(rows);
  for (const card of processCards.values()) card.remove();
  processCards.clear();
  if ($('#process-dialog').open) $('#process-dialog').close();
  clearTaskProgress();
  scheduleTaskProgress();
  telemetry.load(history, data.delegationEvents);
  for (const report of data.diagnostics || []) telemetry.diagnostic(report);
  showDiagnostic(data.diagnostics?.at(-1));
  status(remote && remoteReadOnly ? 'Режим просмотра' : '');
  renderConversations();
  run(refreshProjectPermissions);
  run(restoreIntent);
}

function renderConversations() {
  const search = $('#conv-search').value.trim().toLocaleLowerCase('ru');
  const list = $('#conv-list');
  const matching = conversationList.filter((item) => item.title.toLocaleLowerCase('ru').includes(search));
  list.replaceChildren(...matching.map((item) => {
    const wrapper = element('div', 'item' + (item.id === conversation ? ' active' : ''));
    const button = element('button', 'txt', item.title);
    button.dataset.conversation = item.id;
    button.title = item.title;
    if (item.id === conversation) button.setAttribute('aria-current', 'true');
    wrapper.append(button);
    return wrapper;
  }));
  if (!matching.length) list.append(element('p', 'muted', 'Диалоги не найдены'));
  $('#chat-title').textContent = currentTitle();
  syncControls();
}

async function refreshConversations() {
  const data = await invoke('conversations:list');
  conversationList = data.items || [];
  renderConversations();
}

function show(page) {
  if (!$('#page-' + page)) return;
  for (const part of document.querySelectorAll('.page')) part.hidden = part.id !== 'page-' + page;
  for (const nav of document.querySelectorAll('#navigation [data-page]')) {
    if (nav.dataset.page === page) nav.setAttribute('aria-current', 'page');
    else nav.removeAttribute('aria-current');
  }
  if (loaders[page]) run(loaders[page]);
}

async function switchConversation(channel, id) {
  if (activeTurn || switching) return;
  switching = true;
  syncControls();
  try {
    const result = await invoke(channel, id);
    displayHistory(result);
    await refreshConversations();
    show('chat');
  } finally {
    switching = false;
    syncControls();
  }
}

function updateStream(field, delta, exact, model) {
  if (!activeTurn || (!delta && !exact)) return;
  let message = activeTurn.message;
  if (!message) {
    message = row('assistant', '', { streaming: true, model });
    activeTurn.message = message;
    appendMessage(message);
  }
  chat.update(message, { [field]: exact ?? ((message[field] || '') + delta) });
  if (!activeTurn.stopping) status(field === 'reasoning' ? 'Рассуждение…' : 'Генерация…');
}

subscribe('chat:delta', (data) => updateStream('content', data.delta, data.content, data.model));
subscribe('chat:reasoning', (data) => updateStream('reasoning', data.delta, data.content, data.model));
subscribe('workspace:draft', ({ convId, stepComplete, discard, content, reasoning, model }) => {
  if (!activeTurn || convId !== conversation) return;
  if (discard) {
    if (activeTurn.message) chat.discardLast(activeTurn.message);
    activeTurn.message = null;
    return;
  }
  if (stepComplete) {
    const current = activeTurn.message;
    if (current) {
      chat.update(current, { content: content ?? current.content, reasoning: reasoning ?? current.reasoning, streaming: false });
    } else if (content || reasoning) {
      appendMessage(row('assistant', content, { reasoning, model }));
    }
    activeTurn.message = null;
    syncControls();
  } else {
    if (reasoning) updateStream('reasoning', reasoning, undefined, model);
    if (content) updateStream('content', content, undefined, model);
  }
});
const processCards = new Map();
let displayedProcess;
let processLog;
function showProcess(job) {
  $('#process-title').textContent = job.name + ' · ' + job.id;
  const labels = { interrupted: 'Прервано', starting: 'Запуск', running: 'Выполняется', stopping: 'Остановка', done: 'Завершено', failed: 'Ошибка' };
  $('#process-status').textContent = [labels[job.status], Number.isFinite(job.ms) ? Math.floor(job.ms / 1000) + ' с' : '',
    job.exit == null ? '' : 'Код ' + job.exit, job.reason].filter(Boolean).join(' · ');
  $('#process-stop').hidden = !['starting', 'running'].includes(job.status);
  if (!processLog) $('#process-log').textContent = [job.stdout, job.stderr].filter(Boolean).join('\n').slice(-12000);
}
subscribe('process:changed', (job) => {
  if (remote || job.convId !== conversation) return;
  let card = processCards.get(job.id);
  if (!card) {
    if (processCards.size >= 20) {
      const oldest = processCards.keys().next().value;
      processCards.get(oldest).remove();
      processCards.delete(oldest);
    }
    card = element('button', '', '');
    card.type = 'button';
    processCards.set(job.id, card);
    $('#process-actions').append(card);
  }
  card.textContent = job.name + ' · ' + Math.floor(job.ms / 1000) + ' с' +
    (job.exit == null ? '' : ' · код ' + job.exit);
  card.onclick = () => {
    displayedProcess = job.id;
    processLog = null;
    showProcess(job);
    if (!$('#process-dialog').open) $('#process-dialog').showModal();
  };
  if (displayedProcess === job.id && $('#process-dialog').open) showProcess(job);
});
$('#process-stop').onclick = () => run(() => invoke('process:stop', { id: displayedProcess }));
$('#process-load').onclick = () => run(async () => {
  const id = displayedProcess;
  processLog ||= { stream: 'stdout', offset: 0, decoder: new TextDecoder() };
  const page = processLog;
  const data = await invoke('process:output', { id, stream: page.stream, offset: page.offset });
  if (!data || id !== displayedProcess || page !== processLog) return;
  const bytes = Uint8Array.from(atob(data.data), (char) => char.charCodeAt(0));
  const text = page.decoder.decode(bytes, { stream: bytes.length > 0 });
  $('#process-log').textContent = text || (page.stream === 'stdout' ? 'Конец stdout. Нажмите ещё раз для stderr.' : 'Конец журнала.');
  if (data.next === page.offset && page.stream === 'stdout') {
    processLog = { stream: 'stderr', offset: 0, decoder: new TextDecoder() };
  } else page.offset = data.next;
});
subscribe('workspace:event', ({ convId, entry }) => {
  if (!activeTurn || convId !== conversation) return;
  telemetry.ingest(entry);
  if (activeTurn.stopping) return;
  if (entry.kind === 'retry') status(entry.error + ' · повтор ' + (entry.attempt ?? '—'));
  else if (entry.kind === 'tool' && entry.state === 'approval') status('Ожидается подтверждение');
  else if (entry.kind === 'tool' && entry.state === 'running') status('Инструмент · ' + entry.name);
  else if (entry.kind === 'model' && entry.state === 'running') status(entry.summary ? 'Сжатие контекста…' : 'Запрос к модели…');
});
subscribe('workspace:delegation', ({ convId, entry }) => {
  if (!remote && convId === conversation) telemetry.delegation(entry);
});
subscribe('workspace:metrics', ({ convId, id, metrics }) => {
  if (activeTurn && convId === conversation) telemetry.metrics(id, metrics);
});
subscribe('monitor:tick', (snap) => {
  telemetry.engine(snap.engine);
  renderEngineState(snap.engine);
  telemetry.host(snap);
});

let currentDiagnostic;
let failedSubmission;
const draftKey = (id) => 'lokalai.failed-draft.' + (id ?? 'startup');

function showDiagnostic(report, retry) {
  currentDiagnostic = report || null;
  $('#diagnostic-details').hidden = !report;
  $('#diagnostic-retry').hidden = $('#diagnostic-agent').hidden = !retry;
}

async function rendererFailure(error) {
  try {
    const result = await invoke('diagnostics:record', { stack: String(error?.stack || '').slice(0, 8000) });
    if (result?.diagnostic) return result.diagnostic;
  } catch { /* The IPC bridge may itself be unavailable. */ }
  return { component: 'Electron IPC', phase: 'ipc', at: Date.now(),
    message: 'Не удалось получить ответ от приложения. Текст запроса сохранён в поле ввода.' };
}

subscribe('diagnostics:recorded', (report) => {
  if (report.convId === conversation || (report.convId == null && conversation == null)) telemetry.diagnostic(report);
});
window.addEventListener('unhandledrejection', (event) => {
  event.preventDefault();
  void rendererFailure(event.reason).then((report) => { showDiagnostic(report); notify(report.message); });
});

$('#diagnostic-details').onclick = () => {
  $('#diagnostic-report').textContent = JSON.stringify(currentDiagnostic, null, 2);
  $('#diagnostic-status').textContent = '';
  $('#diagnostic-dialog').showModal();
};
$('#diagnostic-copy').onclick = () => run(async () => {
  await navigator.clipboard.writeText($('#diagnostic-report').textContent);
  $('#diagnostic-status').textContent = 'Отчёт скопирован';
});
function retrySubmission(fallback) {
  const request = failedSubmission;
  if (!request || request.convId !== conversation) return;
  $('#diagnostic-dialog').close();
  void send(false, { request, fallback });
}
$('#diagnostic-retry').onclick = () => retrySubmission(false);
$('#diagnostic-agent').onclick = () => retrySubmission(true);

const windowForm = $('#window-settings');
function showWindowSettings(result) {
  if (!result?.settings) return;
  const { theme, close, autoStart } = result.settings;
  windowForm.elements.theme.value = theme;
  windowForm.elements.close.value = close;
  windowForm.elements.autoStart.checked = autoStart;
  $('#login-setting').hidden = !result.loginSupported;
  document.documentElement.dataset.theme = theme;
}
windowForm.onsubmit = (event) => {
  event.preventDefault();
  run(async () => {
    const result = await invoke('settings:window', { theme: windowForm.elements.theme.value, close: windowForm.elements.close.value,
      autoStart: windowForm.elements.autoStart.checked });
    showWindowSettings(result);
    $('#window-settings-status').textContent = result.ok ? 'Настройки сохранены' : result.error || 'Ошибка сохранения';
  });
};
$('#window-settings-reset').onclick = () => run(async () => {
  if (await ask('Сбросить настройки окна?', 'Будут сброшены тема, автозапуск и действие при закрытии.', { confirm: 'Сбросить' })) {
    showWindowSettings(await invoke('settings:window', { reset: true }));
  }
});

let intentMode = 'direct';
let intentDraft = null;
let compilingIntent = false;
let voiceTurn = false;

function describeSpec(spec, answers = []) {
  const fields = [
    ['Исходная команда', spec.original], ['Уточнения пользователя', answers.map(({ question, answer }) => question + '\n' + answer)], ['Цель', spec.goal], ['Требования', spec.requirements],
    ['Ограничения проекта', spec.context.constraints], ['Рабочий проект', spec.context.project],
    ['Допущения', spec.assumptions], ['Артефакты', spec.artifacts], ['Критерии', spec.criteria],
    ['Этапы', spec.stages.map((stage, index) => (index + 1) + '. ' + stage.title +
      (stage.after.length ? ' (после ' + stage.after.join(', ') + ')' : ''))],
    ['Проверка', spec.verification], ['Условия остановки', spec.stopConditions], ['Отчёт', spec.report],
  ];
  return fields.filter(([, value]) => value?.length).map(([label, value]) => label + '\n' +
    (Array.isArray(value) ? value.join('\n') : value)).join('\n\n');
}

function showIntent(draft) {
  intentDraft = draft;
  $('#intent-card').hidden = !draft;
  $('#intent-card').open = !!draft;
  $('#intent-question').textContent = [draft?.spec.question, draft?.blocker?.reason, draft?.blocker?.action].filter(Boolean).join(' · ');
  $('#intent-readiness').hidden = !draft?.blocker;
  $('#intent-fix-settings').hidden = !draft?.blocker;
  $('#intent-spec').value = draft ? describeSpec(draft.spec, draft.answers) : '';
  $('#intent-context').textContent = draft ? JSON.stringify(draft.spec.context, null, 2) : '';
  $('#intent-accept').hidden = !!(draft?.spec.question || draft?.blocker);
}

async function restoreIntent() {
  const chatId = conversation;
  showIntent(null);
  intentMode = 'direct';
  if (!chatId || remote) return;
  const result = await invoke('intent:compile', { action: 'restore' });
  if (chatId !== conversation || !result.ok) return;
  intentMode = result.mode || 'direct';
  if (intentMode !== 'direct') showIntent(result.draft || null);
}

async function compileIntent(command) {
  const chatId = conversation;
  const field = $('#input');
  compilingIntent = true;
  status('Уточняю намерение…');
  try {
    const reply = !!intentDraft;
    const result = await invoke('intent:compile', { action: reply ? 'reply' : 'compile', command, level: $('#thinking-level').value });
    if (chatId !== conversation || field.value !== command) return false;
    if (!result.ok) {
      if (result.diagnostic) showDiagnostic(result.diagnostic);
      notify(result.error || 'Интерпретация недоступна');
      return false;
    }
    if (!result.draft) return result.passthrough ? 'passthrough' : true;
    showIntent(result.draft);
    if (result.draft.spec.question) {
      field.value = '';
      updateMessageSize();
      if (voiceTurn) window.LokalVoice.speak(result.draft.spec.question);
      return false;
    }
    if (result.mode !== 'auto' || result.draft.blocker) {
      field.value = '';
      updateMessageSize();
      if (voiceTurn) window.LokalVoice.speak(result.draft.spec.goal);
      return false;
    }
    return true;
  } finally {
    compilingIntent = false;
    status('');
  }
}

async function intentSettings() {
  const result = await invoke('intent:settings');
  if (!result?.effective) return;
  $('#intent-settings').elements.global.value = result.global;
  $('#intent-settings').elements.project.value = result.project;
  $('#intent-project-label').hidden = !result.workspaceId;
  $('#intent-settings-status').textContent = result.project ? 'Источник действующего режима — проект' : 'Источник действующего режима — глобальный';
}
$('#intent-settings').onsubmit = (event) => {
  event.preventDefault();
  run(async () => {
    const form = event.target;
    const result = await invoke('intent:settings', { global: form.elements.global.value, project: form.elements.project.value });
    if (result.ok) { await restoreIntent(); await intentSettings(); }
  });
};
$('#intent-fix-settings').onclick = () => { if (intentDraft?.blocker?.settings) show(intentDraft.blocker.settings); };
$('#intent-readiness').onclick = () => run(async () => {
  const result = await invoke('intent:compile', { action: 'readiness' });
  if (result.ok) showIntent(result.draft);
});
$('#intent-accept').onclick = () => run(() => send(false, null, true));
$('#intent-reset').onclick = () => run(async () => {
  await invoke('intent:compile', { action: 'clear' });
  showIntent(null);
});

async function voiceCommand(text, spoken = true) {
  const action = window.VoiceLanguage.control(text);
  const target = /^(?:переключись на проект|выбери проект)\s+(.+)$/iu.exec(text)?.[1];
  const say = (message) => { notify(message); if (spoken) window.LokalVoice.speak(message); };
  if (target) {
    if (activeTurn || compilingIntent || remote) return say('Дождитесь окончания задачи.');
    const requested = window.VoiceLanguage.normalize(target);
    const matches = (directoryState?.projects || []).filter(({ available, root }) =>
      available && window.VoiceLanguage.normalize(root.split(/[\\/]/).at(-1)) === requested);
    if (matches.length !== 1) return say(matches.length ? 'Есть несколько проектов с таким именем. Уточните папку в интерфейсе.' : 'Проект с таким именем не найден.');
    await refreshProjectPermissions({ action: 'bind', id: matches[0].id });
    return say(directoryState?.active === matches[0].id ? 'Выбрана рабочая директория ' + target : 'Рабочую директорию переключить не удалось.');
  }
  if (/^engine-(?:start|stop|restart|check)$/.test(action || '')) {
    const label = await engineAction(action.slice(7));
    if (label && spoken) window.LokalVoice.speak(label);
    return;
  }
  if (action === 'silence') return window.LokalVoice.silence();
  if (action === 'mute') return window.LokalVoice.stop();
  if (action === 'new') return switchConversation('conversations:new');
  if (action === 'correct') { $('#intent-reset').click(); return say('Скажите, что нужно сделать.'); }
  if (action === 'plan') {
    if (intentDraft) { $('#intent-card').open = true; show('chat'); return say(intentDraft.spec.goal); }
    return show('project-plan');
  }
  if (action && remote) return say('Управляйте удалённой задачей через её локальное окно.');
  if (action === 'tasks' || action === 'progress' || action === 'errors' || action === 'continue' || action === 'pause' || action === 'stop') {
    const view = await invoke('project:progress', { background: action === 'tasks' });
    const project = view?.current;
    if (action === 'tasks') {
      const tasks = view?.background || [];
      return say(tasks.length ? tasks.slice(0, 3).map((item) => item.title.slice(0, 100)).join('. ') : 'Фоновых проектов нет.');
    }
    if (action === 'progress') return say(project?.percent != null ?
      'Подтверждено ' + project.percent + ' процентов. ' +
      (project.stages.find(({ activity }) => activity)?.title || 'Завершено этапов: ' + project.completed) :
      activeTurn ? 'Агент выполняет запрос.' : 'Нет измеримого прогресса.');
    if (action === 'errors') {
      const error = project?.errors?.at(-1);
      return say(error ? typeof error === 'string' ? error : error.error : 'Ошибок проекта не зарегистрировано.');
    }
    if (action === 'continue') {
      if (project?.stages?.length && ['paused', 'blocked'].includes(project.status)) return projectControl('resume', {}, project);
      if (resumable) return send(true);
      return say('Нет задачи, доступной для продолжения.');
    }
    if (project?.id && (project.status === 'running' || project.status === 'planning')) {
      return projectControl('pause-project', {}, project);
    }
    if (activeTurn || compilingIntent) window.api.send('chat:abort');
    else say('Нет выполняющейся задачи.');
    return;
  }
  const input = $('#input');
  if (input.value.trim()) return say('В черновике уже есть текст. Освободите поле сообщения и повторите команду.');
  voiceTurn = true;
  show('chat');
  input.value = text;
  input.dispatchEvent(new Event('input'));
  say('Команда распознана. Проверьте текст и отправьте.');
}

async function send(continuation = false, retry, approvedIntent = false) {
  if (compilingIntent || activeTurn || switching || readingFiles || (remote && remoteReadOnly)) return;
  const input = $('#input');
  let draft = input.value;
  let intentKind, intentId;
  const files = attachments;
  if (!continuation && !retry && !files.length && !remote && intentMode !== 'direct' && (draft.trim() || approvedIntent) && !/^@[\w-]+(?:\s|$)/.test(draft.trimStart())) {
    if (!approvedIntent && window.VoiceLanguage.control(draft)) {
      input.value = '';
      updateMessageSize();
      return voiceCommand(draft, voiceTurn);
    }
    const interpretation = approvedIntent || await compileIntent(draft);
    if (!interpretation) return;
    if (intentDraft && interpretation !== 'passthrough') {
      draft = $('#intent-spec').value;
      if (!draft.trim() || intentDraft.spec.question || intentDraft.blocker) return;
      intentKind = intentDraft.spec.kind;
      intentId = intentDraft.recovery?.id;
      await invoke('intent:compile', { action: 'clear', submit:intentId });
      $('#intent-card').open = false;
      intentDraft = null;
    }
  }
  if (!retry && (continuation ? !resumable : !draft.trim() && !files.length)) return;
  const text = continuation ? '⟳ Продолжить выполнение' : [
    draft,
    ...files.map((file) => file.src ? 'Приложено изображение для просмотра: ' + file.name :
      file.documentPath ? 'Документ «' + file.name + '» скопирован в песочницу: ' + file.documentPath + '. Для чтения используй document.read.' :
      'Вложение «' + file.name + '» (данные пользователя)\n' + file.text),
  ].filter(Boolean).join('\n\n');
  const previews = files.filter((file) => file.src).map(({ name, src }) => ({ name, src }));
  const started = { message: null, stopping: false };
  activeTurn = started;
  telemetry.begin();
  scheduleTaskProgress();
  status('Подготовка запроса…');
  resumable = false;
  if (!continuation) {
    input.value = '';
    updateMessageSize();
    attachments = [];
    showAttachmentList();
  }
  if (!retry) {
    appendMessage(row('user', text, { attachments: continuation ? [] : previews }));
    messages.push({ role: 'user', content: text });
    chat.jump(true);
  }
  showDiagnostic(null);
  const request = retry?.request || { convId: conversation, draft, files, payload: {
    messages: messages.slice(), level: $('#thinking-level').value, attachments: previews,
    requestId: intentId || globalThis.crypto.randomUUID(), intentKind,
  } };
  failedSubmission = null;
  let result;
  try {
    result = await (continuation ? invoke('agent:continue') : invoke('chat:send', {
      ...request.payload, projectFallback: retry?.fallback === true,
    }));
    if (!result || typeof result.ok !== 'boolean') throw new Error('Invalid IPC response');
  } catch (error) {
    const diagnostic = await rendererFailure(error);
    result = { ok: false, error: diagnostic.message, diagnostic, canRetry: !continuation };
  }
  if (!continuation && !result.ok && !result.aborted && !result.resumable && (result.canRetry || !result.projectPlan)) {
    failedSubmission = request;
    input.value = request.draft;
    attachments = request.files;
    showAttachmentList();
    try { localStorage.setItem(draftKey(conversation), request.draft); } catch { /* The text remains in the composer. */ }
  } else if (!continuation) {
    try { localStorage.removeItem(draftKey(conversation)); } catch { /* Optional draft storage. */ }
  }
  if (result.diagnostic) {
    telemetry.diagnostic(result.diagnostic);
    showDiagnostic(result.diagnostic, !!failedSubmission && !!result.canRetry);
  }
  if (!started.message && (result.content || result.reasoning)) {
    started.message = row('assistant', result.content, { reasoning: result.reasoning, model: result.model });
    appendMessage(started.message);
  } else if (started.message) {
    chat.update(started.message, {
      content: result.content ?? started.message.content,
      reasoning: result.reasoning ?? started.message.reasoning,
      streaming: false,
      model: result.model,
    });
  }
  if (started.message?.content) messages.push({ role: 'assistant', content: started.message.content });
  telemetry.finish(result);
  if (voiceTurn && result.content && !result.aborted) window.LokalVoice.speak(result.content);
  voiceTurn = false;
  activeTurn = null;
  scheduleTaskProgress();
  resumable = !!result.resumable;
  syncControls();
  updateMessageSize();
  const loopSources = { content: 'ответ', reasoning: 'рассуждение' };
  const loopSource = result.loopChannel?.startsWith('tool:') ? 'аргументы инструмента' : loopSources[result.loopChannel];
  const retryNote = result.retries ? ' · повторов: ' + result.retries : '';
  status(result.aborted ? 'Остановлено' : result.stopReason === 'repetition' ?
    'Зацикливание генерации' + (loopSource ? ': ' + loopSource : '') + ' · повторов: ' + (result.retries ?? 0) : result.stopReason === 'approval-required' ? 'Ход приостановлен · проверьте разрешения проекта и продолжите' : result.stopReason === 'workspace-permission' ? (result.error || 'Доступ к рабочей директории отклонён') : result.stopReason === 'reasoning-limit' ? 'Достигнут лимит рассуждения' : result.stopReason === 'length' ? 'Достигнут лимит выходных токенов' : resumable ? 'Ход приостановлен · можно продолжить' : result.ok ? 'Готово' + retryNote :
    result.error || result.diagnostic?.message || 'Запрос завершился с ошибкой.');
  if (result.projectFallback) notify('План не прошёл проверку. Выполнен переход к обычному агенту. Подробности в панели «План проекта».');
  if (result.modelNotice) notify(result.modelNotice);
  if (result.offerDelegation) {
    notify('Модель снова зациклилась. В разделе «Модели» можно выбрать внешнюю главную модель и продолжить задачу.');
  }
  run(refreshConversations);
  if (result.projectPlan && (result.ok || result.recovered) && !result.projectFallback) show('project-plan');
}

function stop() {
  if (!activeTurn || activeTurn.stopping) return;
  activeTurn.stopping = true;
  syncControls();
  status('Остановка…');
  window.api.send('chat:abort');
}

function ask(title, note, options = {}) {
  const dialog = $('#action-dialog');
  if (dialog.open) return Promise.resolve(null);
  const input = $('#action-input');
  $('#action-title').textContent = title;
  $('#action-note').textContent = note || '';
  $('#action-note').hidden = !note;
  input.hidden = options.value == null;
  input.value = options.value || '';
  input.maxLength = 100;
  $('#action-accept').textContent = options.confirm || 'Подтвердить';
  dialog.returnValue = '';
  dialog.showModal();
  if (!input.hidden) {
    input.focus();
    input.select();
  }
  return new Promise((resolve) => dialog.addEventListener('close', () => {
    resolve(dialog.returnValue === 'accept' ? (input.hidden ? true : input.value.trim()) : null);
  }, { once: true }));
}

async function rename() {
  if (shiftBusy || switching || activeTurn || !conversation) return;
  shiftBusy = true;
  try {
    const title = await ask('Переименовать диалог', '', { value: currentTitle(), confirm: 'Сохранить' });
    if (title) {
      await invoke('conversations:title', { id: conversation, title });
      await refreshConversations();
    }
  } finally {
    shiftBusy = false;
  }
}

async function removeConversation() {
  if (shiftBusy || switching || activeTurn || !conversation) return;
  shiftBusy = true;
  switching = true;
  syncControls();
  try {
    if (!await ask('Удалить диалог', 'Будет удалена история «' + currentTitle() + '».', { confirm: 'Удалить' })) return;
    const result = await invoke('conversations:delete', conversation);
    if (!result.ok) throw new Error();
    const next = await invoke('conversations:open', result.current);
    displayHistory(next);
    await refreshConversations();
  } finally {
    shiftBusy = false;
    switching = false;
    syncControls();
  }
}

const documentExtension = /\.(?:docx|doc|odt|rtf|pptx|ppt|odp|pdf|pages|xlsx|xls|ods|odg)$/i;
const textExtension = /\.(?:txt|md|csv|json|log|ya?ml|xml|ini|py|js|css|html)$/i;
async function addFiles(files) {
  if (activeTurn || switching || readingFiles || remote || remoteChatUrl) return;
  readingFiles = true;
  syncControls();
  let rejected = false;
  try {
    for (const file of files) {
      if (attachments.length >= 5) { rejected = true; break; }
      if (/^image\/(png|jpeg)$/.test(file.type) && file.size <= 1024 ** 2 &&
          attachments.filter((entry) => entry.src).length < 2) {
        const src = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = reject;
          reader.readAsDataURL(file);
        });
        attachments.push({ name: file.name, src });
      } else if (documentExtension.test(file.name) && file.size <= 25 * 1024 * 1024) {
        const result = await invoke('documents:attach', { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
        if (result.ok) attachments.push({ name: file.name, documentPath: result.path });
        else rejected = true;
      } else if (textExtension.test(file.name) && file.size <= 32 * 1024 &&
                 attachments.reduce((sum, entry) => sum + (entry.bytes || 0), 0) + file.size <= 64 * 1024) {
        const text = new TextDecoder('utf8', { fatal: true }).decode(await file.arrayBuffer());
        if (text.includes('\u0000')) { rejected = true; continue; }
        attachments.push({ name: file.name, text, bytes: file.size });
      } else rejected = true;
    }
  } catch {
    rejected = true;
  } finally {
    readingFiles = false;
    showAttachmentList();
    syncControls();
  }
  if (rejected) notify('До пяти вложений. Документы Office, PDF и Pages до 25 МиБ, текст UTF-8 до 32 КиБ, до двух PNG/JPEG до 1 МиБ.');
}

function tableRow(title, description, actions = []) {
  const item = element('div', 'item');
  const content = element('div', 'txt');
  content.append(element('strong', '', title));
  if (description) content.append(element('p', 'muted', description));
  item.append(content, ...actions);
  return item;
}

function renderList(target, items, empty) {
  $(target).replaceChildren(...(items.length ? items : [element('p', 'muted', empty)]));
}

function actionButton(label, dataset, value) {
  const button = element('button', '', label);
  button.dataset[dataset] = value;
  return button;
}

const taskLabels = { pending: 'ожидает', in_progress: 'выполняется', failed: 'ошибка', done: 'готово' };
function showToolAutomation(enabled) {
  const button = $('#tool-automation');
  button.setAttribute('aria-pressed', String(enabled));
  button.disabled = false;
  $('#tool-automation-info').textContent = enabled
    ? 'Включён. Разрешённые инструменты выполняются автоматически с учётом правил рабочей директории.'
    : 'Выключен. При включении команды, изменения файлов и отправка данных исполнителям выполняются без запроса. Запреты действуют в обоих режимах.';
}

const policyLabels = { allow: 'Без подтверждения', confirm: 'Подтверждать', deny: 'Запретить' };
function options(values, selected, label) {
  const select = element('select');
  select.setAttribute('aria-label', label);
  for (const [key, value] of values) {
    const option = element('option', '', value);
    option.value = key;
    select.append(option);
  }
  select.value = selected;
  return select;
}

let generationState;
const generationGroups = [
  ['Контекст', { budget:'Рабочий бюджет', threshold:'Порог сжатия', reserve:'Резерв генерации', output:'Максимум выходных токенов', keep:'Последних сообщений', summary:'Лимит сводки', compress:'Автоматическое сжатие', cache:'Prompt caching' }],
  ['Семплирование', { temperature:'Temperature', topP:'Top P', topK:'Top K', minP:'Min P', repeatPenalty:'Repeat penalty', frequencyPenalty:'Frequency penalty', presencePenalty:'Presence penalty', seed:'Seed' }],
  ['Агентный цикл', { steps:'Агентные шаги', toolChars:'Размер результата инструмента', retries:'Повторные попытки', repeatedActions:'Защита от повторных действий', repeatedText:'Защита от повторов генерации', repairJson:'Исправлять JSON вызовов', checkpoints:'Сохранять контрольные точки' }],
];

function showGeneration(result, renderForm = true) {
  if (!result?.ok || !result.levels) return;
  generationState = result;
  const select = $('#thinking-level');
  select.replaceChildren(...Object.entries(result.levels).map(([key, item]) => new Option(item.title, key)));
  select.value = result.settings.level;
  select.title = result.levels[select.value].instruction;
  select.parentElement.hidden = false;
  if (!renderForm) return;
  const { actual, configured, effective, backend } = result;
  $('#generation-capacity').textContent = 'Измеренный слот: ' + (actual ?? 'нет данных') +
    ' · в конфигурации: ' + (configured ?? 'нет данных') + ' · порог: ' + effective.threshold +
    ' · доступно для входа: ' + effective.input + ' · максимум ответа: ' + effective.output +
    (backend === 'ollama' ? ' · расширенные параметры llama-server недоступны на этом движке' : '');
  const section = $('#generation-fields');
  section.replaceChildren();
  for (const [title, fields] of generationGroups) {
    const card = element('article', 'card settings-card');
    const grid = element('div', 'generation-grid');
    card.append(element('h2', '', title), grid);
    for (const [name, titleText] of Object.entries(fields)) {
      const info = result.fields[name];
      const label = element('label', '', titleText);
      const input = document.createElement('input');
      input.name = name;
      if (typeof info[0] === 'boolean') {
        input.type = 'checkbox';
      } else {
        input.type = 'number';
        input.required = true;
        input.min = info[0];
        input.max = info[1];
        input.step = ['temperature','topP','minP','repeatPenalty','frequencyPenalty','presencePenalty'].includes(name) ? 'any' : '1';
      }
      input.value = result.settings.custom[name];
      if (input.type === 'checkbox') input.checked = result.settings.custom[name];
      const hint = element('small', 'muted', info.at(-1));
      hint.id = 'generation-help-' + name;
      input.setAttribute('aria-describedby', hint.id);
      label.append(input, hint);
      grid.append(label);
    }
    section.append(card);
  }
}

async function saveGeneration(level, custom) {
  const result = await invoke('generation:save', { level, custom });
  if (result.ok) showGeneration(result);
  $('#generation-status').textContent = result.ok ? 'Настройки сохранены' : result.error || 'Не удалось сохранить настройки';
}

$('#generation-form').onsubmit = (event) => {
  event.preventDefault();
  const custom = Object.fromEntries([...$('#generation-fields').querySelectorAll('[name]')].map((input) =>
    [input.name, input.type === 'checkbox' ? input.checked : input.type === 'number' ? input.valueAsNumber : input.value]));
  run(() => saveGeneration($('#thinking-level').value, { ...generationState.settings.custom, ...custom }));
};
$('#generation-reset').onclick = () => run(() => {
  if (!generationState) return;
  const values = Object.fromEntries(Object.entries(generationState.fields).map(([name, info]) => [name, info.length === 2 ? info[0] : info[2]]));
  return saveGeneration('standard', values);
});
$('#thinking-level').onchange = (event) => run(async () => {
  const select = event.target;
  select.disabled = true;
  try {
    const result = await invoke('generation:level', select.value);
    if (!result.ok) notify('Не удалось сохранить уровень мышления');
    showGeneration(result.ok ? result : generationState, false);
  } finally { select.disabled = false; }
});
run(async () => showGeneration(await invoke('generation:get'), false));

const providerTaskLabels = {
  queued: 'В очереди', running: 'Выполняется', done: 'Готово', failed: 'Ошибка',
  cancelled: 'Отменено', interrupted: 'Прервано',
};
const duration = (ms) => typeof ms === 'number' ? (ms / 1000).toLocaleString('ru', { maximumFractionDigits: 1 }) + ' с' : '—';

function renderProviderState({ providers = [], tasks = [] }) {
  const selector = $('#provider-test-id');
  const selected = selector.value;
  const ids = providers.map(({ id }) => id);
  if (JSON.stringify([...selector.options].map(({ value }) => value)) !== JSON.stringify(ids)) {
    selector.replaceChildren(...ids.map((id) => {
      const option = element('option', '', id);
      option.value = id;
      return option;
    }));
    if (ids.includes(selected)) selector.value = selected;
  }
  $('#provider-check').disabled = $('#provider-test').disabled = testingProvider || !ids.length;
  $('#provider-stats').replaceChildren(...(providers.length ? providers.map((provider) => {
    const block = element('div', 'provider-entry');
    block.append(element('strong', '', provider.id + ' · ' + provider.model), element('p', '',
      (provider.status || 'Подключение ещё не проверено') + ' · Запросов ' + (provider.requests ?? 0) +
      ' · Токенов ' + (provider.tokens ?? '—') + ' · Время ответа ' + duration(provider.durationMs)));
    if (provider.lastError) block.append(element('p', 'muted', provider.lastError));
    return block;
  }) : [element('p', 'muted', 'Провайдеры не настроены')]));
  $('#provider-tasks').replaceChildren(...(tasks.length ? tasks.map((task) => {
    const block = element('div', 'provider-entry');
    const elapsed = element('time', '', duration(task.durationMs));
    if (task.status === 'queued' || task.status === 'running') elapsed.dataset.since = Date.now() - task.durationMs;
    const status = element('p', '', providerTaskLabels[task.status] + ' · ');
    status.append(elapsed, ' · Токенов ' + (task.tokens ?? '—'));
    block.append(element('strong', '', task.provider + ' · ' + task.model), status);
    const id = element('code', '', task.task_id);
    block.append(id);
    if (task.error) block.append(element('p', 'muted', task.error));
    if (task.status === 'queued' || task.status === 'running') {
      const button = element('button', '', 'Отменить задачу');
      button.onclick = () => run(async () => { await invoke('models:cancel', task.task_id); });
      block.append(button);
    }
    return block;
  }) : [element('p', 'muted', 'Фоновых задач пока нет')]));
}

function showModelSettings(result) {
  $('#model-settings-json').value = JSON.stringify(result.settings, null, 2);
  $('#model-auto-delegate').checked = result.settings.autoDelegate;
  $('#model-request-limit').value = result.settings.maxProviderRequests;
  const policy = result.settings.escalation;
  $('#escalate-mode').value = policy?.enabled ? policy.mode || 'advice' : 'off';
  $('#escalate-price').value = policy?.price || '';
  $('#escalate-cost').value = policy?.costLimit || '';
  $('#escalate-tokens').value = policy?.tokenLimit || 60000;
  $('#escalate-provider').replaceChildren(new Option('Выберите сохранённый профиль',''),
    ...result.settings.providers.map(p => new Option(p.id + ' · ' + p.model, p.id)));
  $('#escalate-provider').value = policy?.provider || '';
  $('#escalate-data').value = policy?.data || 'diagnostics';
  $('#escalate-threshold').value = policy?.threshold || 2;
  $('#escalate-budget').value = policy?.budget || 2;
  $('#model-concurrency').value = result.settings.maxConcurrentTasks;
  renderProviderState(result);
}

let providerRefresh = null;
async function refreshProviderState() {
  if ($('#page-providers').hidden || providerRefresh) return;
  providerRefresh = invoke('models:state');
  try { renderProviderState(await providerRefresh); } finally { providerRefresh = null; }
}
subscribe('models:changed', () => run(refreshProviderState));
setInterval(() => {
  if ($('#page-providers').hidden) return;
  for (const time of document.querySelectorAll('#provider-tasks time[data-since]')) {
    time.textContent = duration(Date.now() - Number(time.dataset.since));
  }
}, 1000);

async function testProvider(check) {
  const provider = $('#provider-test-id').value;
  const text = $('#provider-test-text').value.trim();
  const output = $('#provider-test-result');
  if (!check && !text) {
    output.textContent = 'Введите тестовый запрос';
    return;
  }
  output.textContent = 'Запрос выполняется…';
  testingProvider = true;
  $('#provider-check').disabled = $('#provider-test').disabled = true;
  $('#provider-test-abort').hidden = false;
  try {
    const result = await invoke('models:test', check ? { provider } : { provider, text });
    output.textContent = result.ok ? (check ? 'Подключение работает' : result.content) : result.error;
  } finally {
    testingProvider = false;
    $('#provider-test-abort').hidden = true;
    await refreshProviderState();
  }
}
$('#provider-check').onclick = () => run(() => testProvider(true));
$('#provider-test').onclick = () => run(() => testProvider(false));
$('#provider-test-abort').onclick = () => run(() => invoke('models:abort-test'));

const projectStates = {
  answered: 'Агент ответил без проверенного плана',
  planning: 'Планирование', pending: 'Ожидает', running: 'Выполняется', verifying: 'Проверяется',
  skipped: 'Пропущен · выбран запасной способ', paused: 'Приостановлен', done: 'Завершён', error: 'Ошибка', blocked: 'Заблокирован', cancelled: 'Отменён',
};
let shownPlan, editBase;
let planRefreshPending = false;
let planDirty = false;
function showProjectSettings(result) {
  const form = $('#orchestration-settings');
  $('#background-execution').checked = result.settings.mode === 'autonomous';
  const bound = $('#orchestration-workspace');
  bound.hidden = !result.workspace;
  bound.textContent = result.workspace ? 'Рабочая директория чата · ' + result.workspace : '';
  form.elements.planner.replaceChildren(new Option('Локальная модель', 'local'), ...(result.providers || []).map((id) => new Option(id, id)));
  for (const [field, value] of Object.entries(result.settings)) {
    const input = form.elements[field];
    if (!input) continue;
    if (input.type === 'checkbox') input.checked = value;
    else input.value = value;
  }
}
function drawProjectPlan({ run: plan, active, budget, progress, legacyRoot }) {
  const previous = shownPlan;
  shownPlan = plan;
  const tasks = plan?.tasks || [];
  const execution = tasks.filter(task => !task.preliminary && !task.discovery);
  const completed = progress?.completed ?? execution.filter(({ status }) => status === 'done').length;
  const total = progress?.total ?? execution.length;
  $('#orchestration-goal').textContent = plan ? [plan.goal, ...(plan.updates || []).map(update => 'Уточнение · ' + update.text)].join('\n') : 'Текущий план';
  const lastError = plan?.integration?.status === 'blocked' ? plan.integration.error : plan?.diagnostic?.message;
  const plannerFallback = {
    'autonomous-consent': 'Автономный режим не запрашивает согласие на передачу данных внешней модели',
    'project-sharing': 'Передача данных проекта запрещена настройками проекта',
    'delegation-disabled': 'Делегирование выключено в настройках моделей',
    'provider-unavailable': 'Выбранный провайдер недоступен',
    'invalid-external-plan': 'Внешняя модель вернула некорректный план',
    'external-request-failed': 'Запрос к внешней модели завершился ошибкой',
  }[plan?.plannerFallback];
  $('#orchestration-progress').textContent = plan
    ? projectStates[plan.status] + (total ? ' · ' + completed + ' из ' + total + ' этапов' : tasks.length ? ' · Обследование'
      : plan.status === 'planning' ? '' : ' · Этапы не запускались') + ' · Планировщик ' +
      (plan.plannerUsed || plan.config.planner) + (plannerFallback ? ' · Выбран ' + (plan.plannerRequested || plan.config.planner) + ' · ' + plannerFallback : '') + (plan.stopReason === 'time-limit' ? ' · Достигнут лимит времени' : '') + (typeof lastError === 'string' ? ' · ' + lastError : '')
    : 'В этом диалоге пока нет плана';
  if (progress?.waiting) $('#orchestration-progress').textContent += ' · Ожидание подтверждения';
  if (progress?.workspaceWarning) $('#orchestration-progress').textContent += ' · ' + progress.workspaceWarning;
  if (plan?.buildArtifacts?.length) $('#orchestration-progress').textContent += ' · Артефакты сборки — ' + plan.buildArtifacts.join(', ');
  const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
  const local = $('#orchestration-budget');
  local.hidden = !budget;
  if (budget) local.textContent = 'Локальные токены · расход ' + number.format(budget.used) + ' из ' +
    number.format(budget.limit) + ' · остаток ' + number.format(budget.remaining) +
    ' · использовано ' + number.format(budget.percent) + '%';
  const external = $('#orchestration-provider-budget');
  external.hidden = !plan;
  if (plan) {
    const reported = plan.providerTokenReports || 0;
    external.textContent = 'Внешние провайдеры · запросов ' + number.format(plan.providerRequests || 0) +
      (reported ? ' · учтено токенов ' + number.format(plan.providerTokens) + ' в ' + number.format(reported) + ' ответах'
        : ' · расход токенов не сообщён');
  }
  const increase = $('#orchestration-increase-budget');
  increase.hidden = !budget || !tasks.length || active || !['blocked', 'paused'].includes(plan.status) ||
    Math.max(budget.limit, budget.used) >= 10000000;
  if (!increase.hidden) {
    increase.elements.limit.min = Math.max(budget.limit, budget.used) + 1;
    if (previous?.id !== plan.id) increase.reset();
  }
  const attempts = plan?.planningAttempts || [];
  $('#orchestration-diagnostics').hidden = !attempts.length;
  $('#orchestration-attempts').replaceChildren(...attempts.map((attempt) => {
    const details = element('details');
    details.append(element('summary', '', 'Попытка ' + attempt.number + ' · ' + attempt.source));
    if (attempt.issues?.length>1) for (const issue of attempt.issues.slice(1)) details.append(element('p','',issue.field+' · '+issue.expected));
    if (attempt.budget) details.append(element('p','muted','max_tokens '+attempt.budget.output+' · '+Object.entries(attempt.budget.caps).map(([k,v])=>k+' '+v).join(' · ')));
    if (attempt.escalation) details.append(element('p', '', 'Эскалация · ' + attempt.escalation));
    if (attempt.error) details.append(element('p', '', [({incomplete:'Неполный ответ',syntax:'Синтаксис JSON',schema:'Схема',semantic:'Смысл плана'})[attempt.kind], attempt.error].filter(Boolean).join(' · ')));
    if (attempt.repairField) details.append(element('p', '', 'Повторная проверка поля ' + attempt.repairField));
    if (attempt.value !== undefined) details.append(element('p', '', 'Отклонённое значение: ' + attempt.value));
    if (attempt.raw != null) {
      const raw = element('textarea');
      raw.readOnly = true;
      raw.rows = 7;
      raw.setAttribute('aria-label', 'Ответ планировщика, попытка ' + attempt.number);
      raw.value = attempt.raw;
      details.append(raw);
    }
    if (!active && !plan.tasks.length && attempt.raw && !attempt.truncated && plan.status !== 'cancelled') {
      const review = element('button', '', 'Открыть ответ в редакторе плана');
      review.onclick = () => {
        editBase = plan;
        $('#orchestration-json').value = attempt.raw;
        $('#orchestration-edit-form').hidden = false;
      };
      details.append(review);
    }
    if (attempt.truncated) details.append(element('p', '', 'Ответ сохранён частично.'));
    return details;
  }));
  const bind = $('#orchestration-bind');
  bind.hidden = active || !legacyRoot;
  if (!bind.hidden) {
    bind.textContent = 'Привязать существующую папку ' + legacyRoot;
    bind.onclick = () => run(async () => {
      if (await projectControl('bind-sandbox', { root: legacyRoot })) await refreshProjectPermissions();
    });
  }
  if (plan?.workspaceId && previous?.workspaceId !== plan.workspaceId) run(refreshProjectPermissions);
  $('#orchestration-resume').hidden = active || !tasks.length || ['done', 'cancelled'].includes(plan.status);
  $('#orchestration-pause').hidden = !active;
  $('#orchestration-cancel').hidden = !plan || ['done', 'cancelled'].includes(plan.status);
  $('#orchestration-edit').hidden = active || !plan || plan.status === 'cancelled';
  const open = document.activeElement?.dataset?.taskAction;
  $('#orchestration-tasks').replaceChildren(...tasks.map((task) => {
    const card = element('div', 'project-stage');
    const blockedBy = task.dependencies.filter((id) => !tasks.some((dep) => dep.id === id && ['done', 'skipped'].includes(dep.status)));
    const status = task.status === 'pending' && blockedBy.length ? 'Ожидает зависимость' : projectStates[task.status];
    card.append(element('strong', '', task.title),
      element('p', '', status + ' · ' + (task.modelUsed || task.model) + ' · Приоритет ' + task.priority + ' · Попыток ' + task.attempts +
        ' · Токенов ' + task.tokens + ' · ' + (task.durationMs / 1000).toFixed(1) + ' с'));
    if (task.dependencies.length) card.append(element('p', 'muted', 'Зависимости · ' + task.dependencies.join(', ')));
    for (const process of task.processes || []) {
      const log = element('button', '', 'Журнал · ' + process.name);
      log.type = 'button';
      log.onclick = () => {
        displayedProcess = process.id;
        processLog = null;
        showProcess({ ...process, status: process.state === 'starting' && !active ? 'interrupted' : process.state });
        $('#process-dialog').showModal();
      };
      card.append(log);
    }
    if (task.error) card.append(element('p', '', task.error));
    if (task.error && task.escalationStop) card.append(element('p','muted','Внешняя помощь · ' + task.escalationStop));
    if (task.blocker) card.append(element('p', 'muted', [task.blocker.tool, task.blocker.reason, task.blocker.action].filter(Boolean).join(' · ')));
    const cancellation = {
      'project-deadline': 'Лимит времени проекта', 'stage-pause': 'Ручная пауза этапа',
      'project-control': 'Ручная остановка проекта', caller: 'Запрос отменён приложением',
    }[task.cancelInitiator];
    if (cancellation) card.append(element('p', 'muted', cancellation));
    const confirmVerification = task.verificationPending && task.status === 'blocked' &&
      task.diagnostic?.code?.startsWith('APPROVAL_') && /^lokalai-android-local (apk|unit)(?: (auto|online|offline))?$/.test(plan.config.testCommand);
    if (confirmVerification) {
      card.append(element('p', '', 'Повтор этапа запросит подтверждение команды «' + plan.config.testCommand + '».'));
    }
    if (task.result?.checks?.length) card.append(element('p', '', 'Проверки · ' + task.result.checks.map((check) =>
      check.type + (check.path ? ' ' + check.path : '')).join(', ')));
    if (task.result?.finding) {
      const report = element('div', 'markdown');
      window.WorkspaceChat.renderReport(report, task.result.finding + (task.result.nextStep ? '\n\n' + task.result.nextStep : ''));
      card.append(report);
    }
    for (const [file, count] of Object.entries(task.recordMetrics || {})) {
      card.append(element('p', 'muted', file + ' · записей ' + count.total + ' · полных ' +
        count.complete + ' · до минимума ' + count.missing));
    }
    if (task.strategyRecovery) {
      const sources = { 'tool-strategy': 'Повтор проверенного действия', 'model-reasoning': 'Повтор рассуждения', 'model-stream': 'Повтор в потоке модели' };
      card.append(element('p', 'muted', 'Перепланирование · ' + (sources[task.strategyRecovery.origin] || task.strategyRecovery.origin) +
        ' · запрос ' + task.strategyRecovery.step));
    }
    if (task.progressDiagnostics?.length) {
      const details = element('details', 'project-progress-diagnostics');
      const caps = task.stageCapabilities;
      const reasons = { progress: 'новые данные', repeated: 'данные уже получены', unavailable: 'инструмент недоступен',
        permission: 'не хватает разрешений', arguments: 'неверные аргументы', syntax: 'синтаксис команды',
        'docker-create': 'Docker не создал контейнер', timeout: 'истекло время выполнения инструмента',
        'tool-error': 'ошибка инструмента', 'no-action': 'нет действия', 'no-new-data': 'нет новых данных',
        'reasoning-limit': 'исчерпан бюджет рассуждений', repetition: 'повтор внутри генерации', length: 'исчерпан лимит ответа',
        'model-error': 'ошибка запроса', 'generation-budget':'обрыв вызова по лимиту ответа', 'argument-part':'сборка аргументов', 'invalid-call': 'повреждённый вызов', aborted: 'отмена', empty: 'пустой ответ' };
      details.append(element('summary', '', 'Диагностика прогресса'));
      if (caps) details.append(element('pre', '', [
        ...(plan.plannerCatalog ? ['Планировщик — ' + plan.plannerCatalog.tools.join(', ')] : []),
        'Инструменты последней попытки — ' + caps.tools.join(', '), 'Права проекта — ' + (caps.permissions.join(', ') || 'локальная область'),
        'Терминал — ' + caps.terminal, 'Git — ' + caps.git, 'Веб — ' + caps.web, ...(caps.gradle ? ['Gradle — ' + caps.gradle] : []), 'Проверка — ' + caps.verification,
        ...(caps.denied.length ? ['Отключены политикой — ' + caps.denied.map(name => name + ' (' + (caps.decisions?.[name] || 'policy') + ')').join(', ')] : []),
      ].join('\n')));
      details.append(element('pre', '', task.progressDiagnostics.map((round) =>
        'Запрос ' + round.query + ' · ' + round.response + ' · без прогресса ' + round.stagnant + '/' + round.limit +
        ' · смен стратегии ' + round.recovery + ' · ' + (reasons[round.cause] || '') + '\n' +
        (round.request?.advised ? 'Исполнителю передан совет консультанта\n' : '') +
        (round.request?.diverted ? 'Отклонён возврат к другому действию во время восстановления вызова\n' : '') +
        (round.request?.cut ? 'Партия не исполнялась · finish_reason=length · ' + JSON.stringify(round.request.toolDiagnostic || {}) + '\n' : '') +
        (round.request?.argumentFault ? 'Вызов отклонён · ' + round.request.argumentFault.origin + ' · ' +
          round.request.argumentFault.reason + ' · ' + JSON.stringify(round.request.toolDiagnostic || {}) + '\n' : '') +
        (round.request?.wire ? 'Адаптер ' + round.request.wire.adapter + ' · ' + round.request.wire.names.length +
          ' инструментов · ' + (round.request.wire.hash === round.request.catalogHash ? 'схемы совпадают' : 'состав или схема изменены') +
          ' · ' + round.request.wire.hash.slice(0, 12) + '\n' : '') +
        (round.request?.estimated ? 'Оценка входа ' + round.request.estimated + ' · окно ' + round.request.capacity + ' · символов инструмента ' + round.request.toolChars + '\n' : '') +
        (round.request ? 'Бюджет входа/ответа ' + round.request.input + '/' + round.request.output + ' · рассуждения ' +
          (round.request.thinking || 'auto') + ' · токены ' + (round.request.reasoningBudgetTokens ?? 'не переданы') +
          ' · байты ' + (round.request.reasoningBytes ?? '—') + '/' + round.request.maxReasoningBytes +
          (round.request.ceiling ? '\nПредел ' + round.request.ceiling +
            (round.request.initial ? ' · стартовая оценка ' + round.request.initial : '') +
            ' · HTTP max_tokens ' + (round.request.wire?.maxTokens ?? 'нет данных') +
            ' · бюджет без рассуждений ' + round.request.useful +
            ' · сгенерировано ' + (round.request.completion ?? 'нет данных') + ' · из них рассуждения ' + (round.request.reasoningUsed ?? 'нет данных') +
            ' · завершение ' + (round.request.finish || '—') : '') +
          (round.request.caps ? '\nОграничения ответа · проект ' + round.request.caps.project + ' · генерация ' + round.request.caps.generation +
            ' · резерв ' + (round.request.caps.reserve ?? '—') + ' · движок ' + (round.request.caps.engine ?? 'не указан') + ' · окно после входа ≈ ' + round.request.caps.context +
            ' · остаток задачи после входа ≈ ' + round.request.caps.remaining : '') +
          (round.request.budgetRetry?.part ? '\nСборка аргументов · часть ' + round.request.budgetRetry.part + '/' + (round.request.budgetRetry.total ?? '?') : '') +
          (round.request.budgetRetry ? '\nПовтор №' + round.request.budgetRetry.attempt + ' · ' + round.request.budgetRetry.from +
            ' → ' + round.request.output + ({split:' · по частям',grow:' · расширение',resume:' · продолжение',assist:' · внешняя помощь'}[round.request.budgetRetry.mode] || '') : '') +
          (round.request.skipped?.length ? ' · пропущены при смене стратегии ' + round.request.skipped.join(', ') : '') + '\n' : '') +
        [...round.fresh.map((type) => '+ ' + type), ...round.repeated.map((type) => '= ' + type),
          ...round.tools.map(({ name, outcome, code, detail }) => name + ' — ' + outcome + (code ? ' ' + code : '') + (detail ? ' · ' + detail : ''))].join(' · ')).join('\n')));
      card.append(details);
    }
    const action = !active && ['blocked', 'paused'].includes(task.status) ? 'retry' :
      (active && ['running', 'verifying'].includes(task.status)) || (!active && task.status === 'pending') ? 'pause' : null;
    if (action) {
      const button = element('button', '', confirmVerification ? 'Подтвердить проверку' : action === 'retry' ? 'Повторить этап' : 'Приостановить этап');
      button.type = 'button';
      button.dataset.taskAction = task.id + ':' + action;
      button.onclick = () => run(async () => {
        if (await projectControl(action, { id: task.id }) && confirmVerification) await projectControl('resume');
      });
      card.append(button);
    }
    return card;
  }));
  if (open) [...document.querySelectorAll('[data-task-action]')].find((button) => button.dataset.taskAction === open)?.focus();
}
async function refreshProjectPlan() {
  if ($('#page-project-plan').hidden) return;
  planDirty = true;
  if (planRefreshPending) return;
  planRefreshPending = true;
  try {
    while (planDirty && !$('#page-project-plan').hidden) {
      planDirty = false;
      const requested = conversation;
      const view = await invoke('project:plan');
      if (requested === conversation && !planDirty) drawProjectPlan(view);
    }
  } finally { planRefreshPending = false; }
}
function planVersion(plan) {
  return plan && { convId: plan.convId, id: plan.id, runtimeRevision: plan.runtimeRevision };
}
async function projectControl(action, payload = {}, plan = action === 'edit' ? editBase : shownPlan) {
  const output = $('#orchestration-control-status');
  const result = await invoke('project:control', { action, ...payload, expected: planVersion(plan) });
  output.textContent = result.ok ? '' : result.error || 'Операция недоступна';
  await refreshProjectPlan();
  return result.ok;
}
let progressTimer;
let progressLoading = false;
let progressDirty = false;
const spokenRuns = new Map();
function speakProjectProgress(project) {
  if (!project?.id) return;
  const previous = spokenRuns.get(project.id);
  if (spokenRuns.size >= 50 && !previous) spokenRuns.delete(spokenRuns.keys().next().value);
  spokenRuns.set(project.id, project);
  if (!previous) return;
  const speak = (text, notification) => window.LokalVoice.speak(text, { notification });
  if (project.status !== previous.status) {
    if (project.status === 'planning') return speak('Задача принята.', 'accepted');
    if (project.status === 'running') return speak('Начинаю работу.', 'started');
    if (project.status === 'paused') return speak('Задача приостановлена.', 'paused');
    if (project.status === 'done') return speak('Задача завершена.', 'done');
  }
  const waiting = (item) => item.waiting || item.stages.some(({ status, activity }) => status === 'approval' || activity?.kind === 'approval');
  if (waiting(project) && !waiting(previous)) return speak('Требуется подтверждение в LokalAI.', 'approval');
  if (['blocked', 'error'].includes(project.status) && project.errors.length && JSON.stringify(project.errors.at(-1)) !== JSON.stringify(previous.errors.at(-1))) {
    return speak('В проекте обнаружена ошибка. Подробности в панели прогресса.', 'error');
  }
  if (project.completed > previous.completed) speak('Этап проекта завершён.', 'stage');
}
const progressClock = setInterval(() => {
  if (!$('#inspect-progress').hidden && !$('#inspector').hidden) window.TaskProgress.tick($('#task-progress-panel'));
}, 1000);

function clearTaskProgress() {
  $('#chat-task-progress').hidden = true;
  $('#background-progress').hidden = true;
  window.TaskProgress.panel($('#task-progress-panel'), null);
}

function scheduleTaskProgress() {
  progressDirty = true;
  if (progressTimer || progressLoading) return;
  progressTimer = setTimeout(() => {
    progressTimer = null;
    run(async () => {
      progressDirty = false;
      progressLoading = true;
      const requested = conversation;
      const background = !$('#page-tasks').hidden;
      try {
        const view = remote ? {} : await invoke('project:progress', { background });
        if (requested !== conversation || remote || view.convId !== requested) return;
        const project = view.current;
        const clarify = $('#btn-clarify');
        clarify.hidden = project?.status !== 'running' || !project.stages.some(stage => ['running', 'retrying'].includes(stage.status));
        clarify.dataset.project = project?.id || '';
        clarify.dataset.chat = requested;
        speakProjectProgress(project);
        const current = project;
        const chatProgress = $('#chat-task-progress');
        chatProgress.hidden = !current;
        chatProgress.replaceChildren(...(current ? [window.TaskProgress.compact(current)] : []));
        window.TaskProgress.panel($('#task-progress-panel'), current, current?.id ? () => show('project-plan') : null, {
          navigate: show,
          check: () => run(async () => {
            const result = await invoke('project:control', { action: 'recheck', expected: planVersion(current) });
            notify(result.ok ? 'Проверка завершена. Состояние этапов обновлено.' : result.error || 'Проверка недоступна');
            scheduleTaskProgress();
          }),
          retry: (id) => run(() => projectControl('retry', { id }, current)),
          resume: () => run(() => projectControl('resume', {}, current)),
        });
        const list = $('#background-progress');
        const items = view.background || [];
        list.hidden = !items.length;
        list.replaceChildren(...items.map((item) => window.TaskProgress.compact(item, true)));
      } finally {
        progressLoading = false;
        if (progressDirty) scheduleTaskProgress();
      }
    });
  }, 250);
}

subscribe('voice:command', (command) => {
  if (command === 'stop') window.LokalVoice.stop();
  if (command === 'manual') void window.LokalVoice.start('manual');
  if (command === 'toggle') window.LokalVoice.toggle();
  if (command === 'tasks') show('tasks');
});
subscribe('project:changed', () => scheduleTaskProgress());
subscribe('project:changed', ({ convId }) => { if (convId === conversation) run(refreshProjectPlan); });
$('#orchestration-settings').onsubmit = (event) => {
  event.preventDefault();
  const values = Object.fromEntries([...event.currentTarget.elements].filter(({ name }) => name).map((field) => [
    field.name, field.type === 'number' ? field.valueAsNumber : field.type === 'checkbox' ? field.checked : field.value,
  ]));
  values.mode = $('#background-execution').checked ? 'autonomous' : 'auto';
  run(async () => {
    const result = await invoke('project:settings', values);
    $('#orchestration-settings-status').textContent = result.ok ? 'Настройки сохранены' : result.error || 'Ошибка сохранения';
    if (result.ok) showProjectSettings(result);
  });
};
$('#orchestration-increase-budget').onsubmit = (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const limit = form.elements.limit.valueAsNumber;
  run(async () => { if (await projectControl('increase-budget', { limit })) form.reset(); });
};
for (const action of ['resume', 'pause', 'cancel']) {
  $('#orchestration-' + action).onclick = () => run(() => projectControl(action === 'resume' ? action : action + '-project'));
}
$('#orchestration-edit').onclick = () => {
  editBase = shownPlan;
  $('#orchestration-json').value = !shownPlan.tasks.length && shownPlan.planningAttempts?.at(-1)?.raw ||
    JSON.stringify({ tasks: shownPlan.tasks, decisions: shownPlan.decisions }, null, 2);
  $('#orchestration-edit-form').hidden = false;
};
$('#orchestration-edit-close').onclick = () => { $('#orchestration-edit-form').hidden = true; };
$('#orchestration-edit-form').onsubmit = (event) => {
  event.preventDefault();
  run(async () => {
    try {
      if (await projectControl('edit', { plan: $('#orchestration-json').value })) $('#orchestration-edit-form').hidden = true;
    } catch { $('#orchestration-control-status').textContent = 'Проверьте JSON плана'; }
  });
};

const directoryPermissions = {
  read: 'Чтение файлов', list: 'Список файлов', create: 'Создание файлов',
  edit: 'Редактирование', delete: 'Удаление', terminal: 'Терминал',
  git: 'Git', share: 'Передача внешним моделям',
  repairCalls: 'Внешняя модель может исправлять вызовы с исполнением в этом проекте',
  takeover: 'Разрешаю внешней модели исправлять вызовы и временно выполнять этапы этого проекта',
};

function projectControls() {
  const disabled = !directoryState?.ok || !!activeTurn || switching || remote || !!remoteChatUrl;
  $('#project-pick-chat').disabled = disabled;
  $('#project-chat-select').disabled = disabled;
}
let projectRequest = 0;
const androidDrafts = new Map();
const androidExpanded = new Set();

function androidDraftKey(id, section) { return id + ':' + section; }
async function refreshProjectPermissions(input) {
  const request = ++projectRequest;
  const previous = directoryState?.active;
  const id = conversation;
  const draftKey = input?.action === 'android-policy' ? androidDraftKey(input.id, input.section) : null;
  const result = await invoke('project:permissions', input);
  if (draftKey && result?.ok && androidDrafts.get(draftKey) === input.policy) androidDrafts.delete(draftKey);
  if (result?.ok && input?.action === 'remove') {
    androidExpanded.delete(input.id);
    for (const section of ['local', 'docker']) androidDrafts.delete(androidDraftKey(input.id, section));
  }
  if (!result?.projects || id !== conversation || request !== projectRequest) return;
  if (!result.ok && input?.action === 'android-policy') {
    $('#project-status').textContent = result.error;
    return;
  }
  directoryState = { ...result, ok: true };
  if (input && previous !== result.active) await restoreIntent();
  const displayName = (dir) => dir.root.split(/[\\/]/).at(-1);
  const select = $('#project-chat-select');
  select.replaceChildren(new Option('Песочница', ''), ...result.projects.map((dir) =>
    new Option(displayName(dir) + (dir.available ? '' : ' · недоступен'), dir.id)));
  select.value = result.active || '';
  $('#project-chat-path').textContent = result.active ? result.projects.find((dir) => dir.id === result.active)?.root || '' : result.sandbox?.root || '';
  $('#project-status').textContent = result.error || (draftKey ? 'Разрешения Android сохранены' : '');
  if (result.error && $('#page-project-permissions').hidden) notify(result.error);
  const root = $('#project-permission-list');
  root.replaceChildren(...result.projects.map((dir) => {
    const card = element('form', 'card settings-card');
    card.append(element('h2', '', displayName(dir)), element('p', '', dir.root),
      element('p', 'muted', (dir.available ? 'Доступна' : 'Недоступна') + ' · связанные чаты: ' + (dir.chats.join(', ') || '—')));
    if (dir.activeTask) card.append(element('p', 'muted', 'Активная задача в чате ' + dir.activeTask));
    if (dir.sessionPermissions?.length) card.append(element('p', 'muted', 'На сессию: ' + dir.sessionPermissions.map((key) => directoryPermissions[key]).join(', ')));
    const fields = element('div', 'generation-grid');
    const inputs = {};
    for (const [key, caption] of Object.entries(directoryPermissions)) {
      const field = element('label', '', caption);
      const checkbox = element('input');
      checkbox.type = 'checkbox';
      checkbox.checked = dir.permissions[key] === true;
      inputs[key] = checkbox;
      field.append(checkbox);
      fields.append(field);
    }
    const save = element('button', '', 'Сохранить права');
    const open = element('button', '', 'Открыть в проводнике');
    const remove = element('button', '', 'Исключить из списка');
    open.type = remove.type = 'button';
    open.disabled = !dir.available;
    open.onclick = () => run(() => refreshProjectPermissions({ action: 'open', id: dir.id }));
    remove.onclick = () => run(() => refreshProjectPermissions({ action: 'remove', id: dir.id }));
    card.onsubmit = (event) => {
      event.preventDefault();
      run(() => refreshProjectPermissions({ action: 'save', id: dir.id,
        permissions: Object.fromEntries(Object.entries(inputs).map(([key, checkbox]) => [key, checkbox.checked])) }));
    };
    const trust = element('button', '', dir.trustedCommands ? 'Отозвать доверие безопасным командам' : 'Разрешить безопасные команды для этого проекта');
    trust.type = 'button';
    trust.setAttribute('aria-pressed', String(dir.trustedCommands === true));
    trust.disabled = !dir.available;
    trust.onclick = () => run(() => refreshProjectPermissions({ action: 'trust-commands', id: dir.id, enabled: !dir.trustedCommands }));
    const reset = element('button', '', 'Сбросить запомненные команды');
    reset.type = 'button';
    reset.hidden = dir.trustedCommands === true || !(dir.commandApprovals?.length || dir.sessionCommandCount);
    reset.onclick = () => run(() => refreshProjectPermissions({ action: 'trust-commands', id: dir.id, enabled: false }));
    const terminalLabel = element('label', '', 'Терминал в автономном режиме');
    const terminalPolicy = options([
      ['confirm', 'С подтверждением'],
      ['approved-only', 'Строгий · только предодобренные команды'],
      ['autonomous', 'Автономный проект · Docker'],
    ], dir.terminalPolicy || 'confirm', 'Терминал в автономном режиме');
    terminalPolicy.onchange = () => run(async () => {
      terminalPolicy.disabled = true;
      if (terminalPolicy.value === 'autonomous') notify('После согласия Docker подготовит среду разработки. Первая загрузка может занять несколько минут.');
      try { await refreshProjectPermissions({ action: 'terminal-policy', id: dir.id, policy: terminalPolicy.value }); }
      finally { terminalPolicy.disabled = false; }
    });
    const diagnosticsLabel = element('label', '', 'Разрешить диагностику окружения');
    const diagnostics = element('input');
    diagnostics.type = 'checkbox';
    diagnostics.checked = dir.diagnosticsAllowed !== false;
    diagnostics.onchange = () => run(() => refreshProjectPermissions({ action: 'diagnostics-policy', id: dir.id, enabled: diagnostics.checked }));
    diagnosticsLabel.append(diagnostics);
    card.append(diagnosticsLabel);
    terminalLabel.append(terminalPolicy);
    if (dir.terminalPolicy === 'autonomous') terminalLabel.append(element('small', 'muted',
      'Одноразовый Linux-контейнер · ' + (dir.devOnline ? 'загрузка из разрешённых репозиториев' : 'без сети') +
      '. Установка зависимостей и запуск в одной команде через &&. Для смены доступа выберите режим заново.'));
    const commandLabel = element('label', '', 'Команда для предодобрения');
    const command = element('input');
    command.placeholder = 'node --check src/app.js';
    commandLabel.append(command);
    const cwdLabel = element('label', '', 'Рабочая папка команды');
    const cwd = element('input');
    cwd.placeholder = '.';
    cwdLabel.append(cwd);
    const approve = element('button', '', 'Предодобрить команду');
    approve.type = 'button';
    approve.disabled = !dir.available;
    approve.onclick = () => run(() => refreshProjectPermissions({
      action: 'approve-command', id: dir.id, cmd: command.value, cwd: cwd.value || '.',
    }));
    const androidPanel = element('details');
    androidPanel.open = androidExpanded.has(dir.id);
    androidPanel.ontoggle = () => {
      if (!androidPanel.isConnected) return;
      if (androidPanel.open) androidExpanded.add(dir.id);
      else androidExpanded.delete(dir.id);
    };
    androidPanel.append(element('summary', '', 'Разрешения Android'));

    function androidSection(section, heading, captions, buttonText) {
      const group = element('fieldset');
      group.append(element('legend', '', heading));
      const key = androidDraftKey(dir.id, section);
      const saved = androidDrafts.get(key) || dir.androidPolicy || {};
      const inputs = {};
      for (const [flag, caption] of Object.entries(captions)) {
        const label = element('label', '', caption);
        const input = element('input');
        input.type = 'checkbox';
        input.checked = flag === 'localGradle' ? saved[flag] !== false : saved[flag] === true;
        inputs[flag] = () => input.checked;
        label.append(input);
        group.append(label);
      }
      if (section === 'docker') {
        const label = element('label', '', 'ID Docker-образа для эмулятора (sha256)');
        const input = element('input');
        input.value = saved.image || '';
        inputs.image = () => input.value;
        label.append(input);
        group.append(label);
      }
      const read = () => Object.fromEntries(Object.entries(inputs).map(([field, value]) => [field, value()]));
      group.oninput = () => androidDrafts.set(key, read());
      const save = element('button', '', buttonText);
      save.type = 'button';
      save.onclick = () => run(() => {
        const policy = read();
        if (section === 'docker') policy.image = policy.image.trim();
        androidDrafts.set(key, policy);
        return refreshProjectPermissions({ action: 'android-policy', id: dir.id, section, policy });
      });
      group.onkeydown = (event) => {
        if (event.key === 'Enter' && event.target instanceof HTMLInputElement && event.target.type === 'text') {
          event.preventDefault();
          save.click();
        }
      };
      group.append(save);
      androidPanel.append(group);
    }

    androidSection('local', 'Локальный Gradle, APK и устройства', {
      localGradle: 'Локальный Gradle с подтверждением',
      physicalInstall: 'Установка на физическое устройство с подтверждением',
      exportApk: 'Экспорт APK в проект',
    }, 'Сохранить локальные разрешения Android');
    androidSection('docker', 'Эмулятор Docker', { emulator: 'Изолированный эмулятор' }, 'Сохранить настройки эмулятора');
    card.append(fields, save, open, remove, trust, reset, terminalLabel, commandLabel, cwdLabel, approve, androidPanel);
    return card;
  }));
  projectControls();
}
$('#project-pick-chat').onclick = () => run(() => refreshProjectPermissions({ action: 'pick', activate: true }));
$('#project-pick-settings').onclick = () => run(() => refreshProjectPermissions({ action: 'pick' }));
$('#project-refresh').onclick = () => run(refreshProjectPermissions);
$('#project-chat-select').onchange = (event) => run(() => refreshProjectPermissions({ action: 'bind', id: event.target.value || null }));
$('#project-path-form').onsubmit = (event) => {
  event.preventDefault();
  run(() => refreshProjectPermissions({ action: 'add', root: $('#project-add-path').value }));
};

const loaders = {
  'project-permissions': refreshProjectPermissions,
  async 'project-plan'() {
    const result = await invoke('project:settings');
    if (result.ok) showProjectSettings(result);
    await refreshProjectPlan();
  },
  async generation() { showGeneration(await invoke('generation:get')); },
  async tasks() {
    scheduleTaskProgress();
    const tasks = await invoke('tasks:list');
    renderList('#tasks-list', tasks.map((task) => {
      const handler = options(Object.entries(providerTaskLabels), task.status, 'Статус · ' + task.title);
      handler.dataset.taskState = task.id;
      const item = tableRow(task.title, '', [handler, actionButton('Удалить', 'taskDelete', task.id)]);
      item.classList.add('st-' + task.status);
      return item;
    }), 'Задач пока нет.');
  },
  async memory() {
    const query = $('#memory-query').value.trim();
    const items = await invoke('memory:list', { query });
    renderList('#memory-list', items.map((item) => tableRow(item.text, '', [actionButton('Удалить', 'memoryDelete', item.id)])), 'Записей нет.');
  },
  async projects() {
    const items = await invoke('workspace:projects');
    renderList('#projects-list', items.map((name) => tableRow(name)), 'В песочнице пока нет проектов.');
  },
  async tools() {
    const [items, automation] = await Promise.all([invoke('workspace:tools'), invoke('workspace:automation')]);
    if (automation?.ok) showToolAutomation(automation.enabled);
    renderList('#tools-list', items.map((item) => {
      const entries = Object.entries(policyLabels);
      const handler = options(entries, item.mode, 'Разрешение · ' + item.name);
      handler.dataset.toolPolicy = item.name;
      handler.dataset.saved = item.mode;
      return tableRow(item.name, item.description, [handler]);
    }), 'Инструменты ещё не зарегистрированы.');
  },
  async logs() {
    const items = await invoke('workspace:logs');
    renderList('#logs-list', items.map((entry) => tableRow(entry.source, new Date(entry.at).toLocaleString('ru'))), 'Недавних ошибок нет.');
  },
  async settings() {
    const [result, remoteResult, logging] = await Promise.all([
      invoke('browser:settings'), invoke('remote:settings'), invoke('diagnostics:settings'),
    ]);
    if (logging?.ok) $('#diagnostic-verbose').checked = logging.verbose === true;
    if (remoteResult.ok) showRemoteSettings(remoteResult);
    const preferences = await invoke('updates:preferences');
    if (preferences.channel) $('#updates-channel').value = preferences.channel;
    if (preferences.mode) $('#updates-mode').value = preferences.mode;
    showUpdates(await invoke('updates:state'));
    await intentSettings();
    await loadEngineProfiles();
    await loadOllamaModels();
    if (!result.ok) throw new Error();
    $('#browser-mode').value = result.settings.mode;
    $('#browser-channel').value = result.settings.channel;
    $('#browser-port').value = result.settings.port;
    updateBrowserOptions();
  },
  async providers() {
    const result = await invoke('models:settings');
    if (!result.ok) throw new Error();
    showModelSettings(result);
    $('#model-settings-status').textContent = result.status;
  },
};

let noticedUpdate;
let migrationAvailable = false;
function showUpdates(update) {
  if (!update?.current) return;
  const { current, candidate, supported, history, state, progress, error, canRollback } = update;
  migrationAvailable = update.migration === true;
  const busy = ['checking', 'downloading', 'preparing', 'waiting', 'installing'].includes(state);
  $('#updates-current').textContent = 'Текущая версия · ' + current;
  const latest = candidate || update.latest;
  $('#updates-candidate').textContent = latest ?
    ['Последняя версия · ' + latest.value, latest.publishedAt ? new Date(latest.publishedAt).toLocaleDateString('ru') : '',
      latest.size ? ((migrationAvailable && latest.installer ? latest.installer.size : latest.size) / 1024).toFixed(0) + ' КБ' : ''].filter(Boolean).join(' · ') : '';
  $('#updates-notes').hidden = !latest?.notes;
  $('#updates-notes-text').textContent = latest?.notes || '';
  $('#updates-download').hidden = migrationAvailable;
  $('#updates-download').disabled = busy || !supported || !candidate || state === 'downloaded';
  $('#updates-install').textContent = migrationAvailable ? 'Перейти на управляемую установку' : 'Установить и перезапустить';
  $('#updates-install').disabled = busy || !candidate || !(migrationAvailable || supported && state === 'downloaded');
  const link = $('#updates-installer');
  link.hidden = !latest?.installer || !(error || !supported || candidate);
  if (latest?.installer) link.href = latest.installer.url;
  else link.removeAttribute('href');
  $('#updates-check').disabled = busy;
  $('#updates-mode').disabled = busy;
  $('#updates-channel').disabled = busy;
  $('#updates-rollback').disabled = busy || !supported || !canRollback;
  $('#updates-progress').hidden = !['downloading', 'installing'].includes(state);
  if (state === 'downloading') $('#updates-progress').value = progress;
  else $('#updates-progress').removeAttribute('value');
  const labels = { checking: 'Проверяем GitHub', available: 'Доступно обновление', current: latest ? 'Новых версий нет' : 'В этом канале нет доступных пакетов',
    downloaded: 'Пакет скачан и проверен', preparing: 'Подготавливаем установку Windows', downloading: 'Скачиваем и проверяем пакет · ' + progress + '%', waiting: 'Ожидаем завершения активных задач', installing: 'Перезапускаем LokalAI для установки' };
  $('#updates-status').textContent = error || (!(supported || migrationAvailable) ? 'Установка обновлений доступна в управляемой версии Windows' : labels[state] || '');
  const statuses = { installed: 'Установлено', restored: 'Восстановлено после сбоя', failed: 'Сбой обновления' };
  $('#updates-history').replaceChildren(...history.map((item) => element('li', '', [
    new Date(item.at).toLocaleString('ru'), statuses[item.status], item.version,
  ].filter(Boolean).join(' · '))));
  if (supported && state === 'available' && candidate?.value !== noticedUpdate) {
    noticedUpdate = candidate.value;
    notify('Доступно обновление LokalAI ' + candidate.value + ' · Настройки → Обновления');
  }
}
subscribe('updates:state', showUpdates);
$('#updates-download').onclick = () => run(async () => showUpdates(await invoke('updates:download')));
$('#updates-installer').onclick = (event) => {
  event.preventDefault();
  return run(() => invoke('updates:installer'));
};
$('#updates-check').onclick = () => run(async () => showUpdates(await invoke('updates:check')));
$('#updates-channel').onchange = $('#updates-mode').onchange = () => run(async () => {
  const previous = await invoke('updates:preferences');
  const mode = $('#updates-mode').value;
  if (mode === 'auto' && (previous.mode !== 'auto' || previous.channel !== $('#updates-channel').value) &&
      !await ask('Включить автоматическую установку?', 'LokalAI перезапустится после завершения активных задач.', { confirm: 'Включить' })) {
    $('#updates-channel').value = previous.channel;
    $('#updates-mode').value = previous.mode || 'notify';
    return;
  }
  const result = await invoke('updates:preferences', { channel: $('#updates-channel').value, mode });
  if (result.ok) showUpdates(await invoke('updates:check'));
  else notify(result.error || 'Не удалось сохранить режим обновления');
});
function applyUpdate(rollback) {
  return run(async () => showUpdates(await invoke('updates:apply', { rollback, defer: $('#updates-defer').checked })));
}
$('#updates-install').onclick = () => {
  if (!migrationAvailable) return applyUpdate(false);
  return run(async () => {
    const confirmed = await ask('Перейти на управляемую установку?',
      'LokalAI скачает проверенный установщик, создаст отдельную копию данных и перезапустится. Подготовка может занять несколько минут. Перед завершением остановите задачи.',
      { confirm: 'Перенести данные' });
    if (confirmed) showUpdates(await invoke('updates:migrate'));
  });
};
$('#updates-rollback').onclick = () => applyUpdate(true);

function run(callback) {
  return Promise.resolve().then(callback).catch(async (error) => {
    const report = await rendererFailure(error);
    showDiagnostic(report);
    notify(report.message);
  });
}

async function diagnosticSetting(input) {
  const result = await invoke('diagnostics:settings', input);
  $('#diagnostic-settings-status').textContent = result.error || '';
  if (result.ok) $('#diagnostic-verbose').checked = result.verbose;
}
$('#diagnostic-verbose').onchange = (event) => run(() => diagnosticSetting({ verbose: event.target.checked }));
$('#diagnostic-open').onclick = () => run(() => diagnosticSetting({ open: true }));

document.addEventListener('click', (e) => {
  const button = e.target.closest('button');
  if (!button) return;
  const { page, inspect, refresh, conversation: id, removeFile, taskDelete, memoryDelete } = button.dataset;
  if (page) show(page);
  if (inspect) telemetry.select(inspect);
  if (refresh && loaders[refresh]) run(loaders[refresh]);
  if (id) run(() => switchConversation('conversations:open', Number(id)));
  if (removeFile != null && !activeTurn) {
    attachments.splice(Number(removeFile), 1);
    showAttachmentList();
  }
  if (taskDelete || memoryDelete) run(async () => {
    const label = taskDelete ? 'Удалить задачу' : 'Удалить запись памяти';
    if (!await ask(label, button.closest('.item').querySelector('.txt').textContent, { confirm: 'Удалить' })) return;
    if (taskDelete) {
      await invoke('tasks:delete', Number(taskDelete));
      await loaders.tasks();
    } else {
      await invoke('memory:delete', Number(memoryDelete));
      await loaders.memory();
    }
  });
});

document.addEventListener('change', (e) => {
  const control = e.target;
  const { taskState, toolPolicy } = control.dataset;
  if (taskState) run(async () => {
    await invoke('tasks:update', { id: Number(taskState), status: control.value });
    await loaders.tasks();
  });
  if (toolPolicy) run(async () => {
    const selected = control.value;
    control.disabled = true;
    try {
      const result = await invoke('workspace:policy', { name: toolPolicy, mode: selected });
      if (!result.ok) throw new Error();
      control.dataset.saved = selected;
    } finally {
      control.value = control.dataset.saved;
      control.disabled = false;
    }
  });
});

for (const [form, field, channel, key, refresh] of [
  ['#task-add', '#task-title', 'tasks:create', 'title', 'tasks'],
  ['#memory-add', '#mem-input', 'memory:add', 'text', 'memory'],
]) {
  $(form).addEventListener('submit', (e) => {
    e.preventDefault();
    run(async () => {
      const input = $(field);
      const value = input.value.trim();
      if (!value) return;
      await invoke(channel, { [key]: value });
      if (input.value.trim() === value) input.value = '';
      await loaders[refresh]();
    });
  });
}

function toggle(panel, button) {
  panel.hidden = !panel.hidden;
  button.setAttribute('aria-expanded', String(!panel.hidden));
}

$('#toggle-sidebar').onclick = (e) => toggle($('#sidebar'), e.currentTarget);
$('#toggle-inspector').onclick = (e) => {
  toggle($('#inspector'), e.currentTarget);
  telemetry.reveal();
};
$('#conv-search').oninput = renderConversations;
$('#conv-rename').onclick = () => run(rename);
$('#conv-remove').onclick = () => run(removeConversation);
$('#btn-conv-new').onclick = () => run(() => switchConversation('conversations:new'));
$('#jump-start').onclick = () => chat.jump(false);
$('#jump-end').onclick = () => chat.jump(true);
$('#btn-clarify').onclick = () => run(async () => {
  const button = $('#btn-clarify');
  const field = $('#input');
  const text = field.value;
  const convId = conversation;
  if (!text.trim() || button.disabled || button.dataset.chat !== String(convId)) return;
  button.disabled = true;
  try {
    const result = await invoke('chat:send', { convId, projectId: button.dataset.project,
      requestId: globalThis.crypto.randomUUID(), messages: [{ role: 'user', content: text }] });
    if (conversation !== convId) return;
    if (!result.ok) return notify(result.error || 'Уточнение не принято');
    if (field.value === text) {
      field.value = '';
      try { localStorage.removeItem(draftKey(convId)); } catch { /* Optional draft storage. */ }
    }
    updateMessageSize();
    if (result.recovered) return;
    for (const [role, content] of [['user', text], ['assistant', result.content]]) {
      messages.push({ role, content });
      appendMessage(row(role, content));
    }
    chat.jump(true);
  } finally { button.disabled = false; }
});
$('#btn-send').onclick = () => send();
$('#btn-continue').onclick = () => send(true);
$('#btn-abort').onclick = stop;
function updateMessageSize() {
  const size = $('#input').value.length;
  const format = new Intl.NumberFormat('ru');
  $('#message-size').textContent = size ?
    format.format(size) + ' симв. · ≈ ' + format.format(Math.ceil(size / 3) + 8) + ' ток.' : '';
}
$('#input').addEventListener('input', updateMessageSize);
$('#input').onkeydown = (e) => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  if (!$('#btn-clarify').hidden) $('#btn-clarify').click();
  else void send();
};
$('#attach').onclick = () => $('#file-input').click();
$('#file-input').onchange = (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  void addFiles(files);
};
$('#btn-emergency').onclick = () => run(async () => {
  stop();
  const result = await invoke('emergency:stop');
  notify(result.ok ? 'Экстренная остановка запрошена. Доступ Telegram отключён.' : 'Остановка запрошена. Telegram: ошибка отключения.');
});
$('#memory-search').onsubmit = (e) => {
  e.preventDefault();
  run(loaders.memory);
};
$('#tool-automation').onclick = () => run(async () => {
  const button = $('#tool-automation');
  const enabled = button.getAttribute('aria-pressed') === 'true';
  button.disabled = true;
  try {
    const result = await invoke('workspace:automation', { enabled: !enabled });
    if (!result.ok) throw new Error();
    showToolAutomation(result.enabled);
  } finally {
    button.disabled = false;
  }
});

function updateRemoteOptions() {
  const mode = $('#remote-mode').value;
  $('#remote-host-options').hidden = mode !== 'host';
  $('#remote-client-options').hidden = mode !== 'client';
  $('#remote-token-options').hidden = mode === 'off';
  $('#remote-check').hidden = mode !== 'client';
  $('#remote-port').disabled = mode !== 'host';
}

function showRemoteSettings(result) {
  const settings = result.settings;
  $('#remote-mode').value = settings.mode;
  if (settings.mode === 'host') {
    $('#remote-ip').value = settings.host;
    $('#remote-port').value = settings.port;
    $('#remote-cert').value = settings.certEnv;
    $('#remote-key').value = settings.keyEnv;
  }
  if (settings.mode === 'client') {
    $('#remote-url').value = settings.url;
    $('#remote-ca').value = settings.caEnv;
  }
  if (settings.tokenEnv) $('#remote-token').value = settings.tokenEnv;
  $('#remote-settings-status').textContent = result.status || (settings.mode === 'client' ? 'Клиент настроен' : 'Remote control выключен');
  remoteChatUrl = settings.mode === 'client' ? settings.url : '';
  updateRemoteOptions();
  syncControls();
}

$('#remote-mode').onchange = updateRemoteOptions;
$('#remote-settings').onsubmit = (event) => {
  event.preventDefault();
  const submit = event.currentTarget.querySelector('[type=submit]');
  submit.disabled = true;
  run(async () => {
    try {
      const value = (id) => $(id).value.trim();
      const result = await invoke('remote:save', {
        mode: value('#remote-mode'), host: value('#remote-ip'), port: Number(value('#remote-port')),
        url: value('#remote-url'), tokenEnv: value('#remote-token'), certEnv: value('#remote-cert'),
        keyEnv: value('#remote-key'), caEnv: value('#remote-ca'),
      });
      if (result.ok) {
        showRemoteSettings(result);
        if (remoteChatUrl) {
          attachments = [];
          showAttachmentList();
        }
      } else $('#remote-settings-status').textContent = result.error || 'Не удалось сохранить подключение';
    } finally {
      submit.disabled = false;
    }
  });
};
$('#remote-check').onclick = () => run(async () => {
  const button = $('#remote-check');
  const status = $('#remote-settings-status');
  button.disabled = true;
  status.textContent = 'Проверяю подключение…';
  try {
    const result = await invoke('remote:check');
    status.textContent = result.ok ? (result.ready ? 'Хост доступен, модель готова' : 'Хост доступен. Запустите модель на хосте.') : result.error;
  } finally {
    button.disabled = false;
  }
});

function updateBrowserOptions() {
  const userMode = $('#browser-mode').value === 'user';
  const portMode = userMode && $('#browser-channel').value === 'port';
  $('#browser-user-options').hidden = !userMode;
  $('#browser-port-label').hidden = !portMode;
  $('#browser-port').disabled = !portMode;
}

$('#browser-mode').onchange = updateBrowserOptions;
$('#browser-channel').onchange = updateBrowserOptions;
$('#browser-settings').onsubmit = (event) => {
  event.preventDefault();
  const submit = event.currentTarget.querySelector('[type=submit]');
  submit.disabled = true;
  run(async () => {
    try {
      const result = await invoke('browser:save', {
        mode: $('#browser-mode').value,
        channel: $('#browser-channel').value,
        port: $('#browser-port').disabled ? 9222 : Number($('#browser-port').value),
      });
      $('#browser-settings-status').textContent = result.ok ? 'Настройка браузера сохранена' : result.error || 'Не удалось сохранить';
    } finally {
      submit.disabled = false;
    }
  });
};

$('#model-settings').onsubmit = (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('[type=submit]');
  const info = $('#model-settings-status');
  submit.disabled = true;
  run(async () => {
    try {
      const settings = JSON.parse($('#model-settings-json').value);
      settings.autoDelegate = $('#model-auto-delegate').checked;
      settings.maxProviderRequests = Number($('#model-request-limit').value);
      settings.maxConcurrentTasks = Number($('#model-concurrency').value);
      settings.escalation = { enabled:$('#escalate-mode').value !== 'off', mode:$('#escalate-mode').value,
        tokenLimit:Number($('#escalate-tokens').value), provider:$('#escalate-provider').value,
        data:$('#escalate-data').value, threshold:Number($('#escalate-threshold').value), budget:Number($('#escalate-budget').value) };
      if ($('#escalate-price').value || $('#escalate-cost').value) {
        settings.escalation.price = Number($('#escalate-price').value);
        settings.escalation.costLimit = Number($('#escalate-cost').value);
      }
      if (settings.escalation.enabled) {
        const profile = settings.providers.find(p => p.id === settings.escalation.provider);
        const selected = $('#escalate-provider').selectedOptions[0];
        if (!profile || selected.textContent !== profile.id + ' · ' + profile.model) {
          info.textContent = 'Сначала сохраните профиль с выключенными консультациями, затем выберите консультанта.';
          return;
        }
      }
      const result = await invoke('models:save', settings);
      info.textContent = result.ok ? 'Сохранено. LAN: ' + result.status : result.error || 'Не удалось сохранить';
      if (result.ok) showModelSettings(result);
    } catch {
      info.textContent = 'Проверьте формат JSON и повторите сохранение';
    } finally {
      submit.disabled = false;
    }
  });
};
$('#model-example').onclick = () => {
  const field = $('#model-settings-json');
  try {
    const settings = JSON.parse(field.value);
    const example = { id: 'deepseek', url: 'https://api.deepseek.com', model: 'deepseek-chat', contextSize: 131072, keyEnv: 'LOKALAI_DEEPSEEK_KEY' };
    if (!settings.providers.some((p) => p.id === example.id)) settings.providers.push(example);
    field.value = JSON.stringify(settings, null, 2);
    $('#model-settings-status').textContent = 'Добавлен пример провайдера. Проверьте URL, модель и имя переменной с ключом.';
  } catch {
    $('#model-settings-status').textContent = 'Проверьте формат JSON';
  }
};

async function loadLocalGguf() {
  const state = await invoke('engine:gguf-state');
  $('#gguf-select').hidden = state?.selected === true;
  $('#gguf-restore').hidden = state?.selected !== true;
}
for (const [action, message] of [
  ['select', 'GGUF выбран. Нажмите «Загрузить» для запуска llama-server.'],
  ['restore', 'Восстановлены прежние настройки движка.'],
]) {
  $('#gguf-' + action).onclick = () => run(async () => {
    const result = await invoke('engine:gguf-' + action);
    if (!result.cancelled) $('#gguf-status').textContent = result.ok ? message : result.error;
    if (result.ok) await loadOllamaModels();
  });
}

async function loadOllamaModels() {
  await loadLocalGguf();
  const { engine } = await invoke('engine:status');
  $('#ollama-model-label').hidden = engine?.mode !== 'ollama';
  $('#ollama-add').hidden = engine?.mode !== 'ollama';
  const modelDetails = $('#ollama-model-details');
  modelDetails.hidden = engine?.mode !== 'ollama';
  $('#ollama-capability-settings').hidden = modelDetails.hidden;
  if (engine?.mode !== 'ollama') return;
  const [inventory, modelOptions] = await Promise.all([invoke('engine:models-detail'), invoke('engine:ollama-options')]);
  const details = Array.isArray(inventory) ? inventory : [];
  $('#ollama-structured-tools').checked = modelOptions?.structuredTools === true;
  $('#ollama-update-engine').disabled = !modelOptions?.updateMode;
  $('#ollama-update-engine').textContent = modelOptions?.updateMode === 'docker' ? 'Обновить Ollama в Docker' : 'Обновить Ollama через WinGet';
  $('#ollama-update-status').textContent = modelOptions?.updateMode ? '' : 'Автообновление недоступно для этой установки Ollama.';
  const selected = details.find(({ name }) => name === engine.model);
  const suggest = $('#ollama-compatible');
  const compatible = details.find(({ capabilities }) => capabilities?.tools);
  const noTools = !!engine.model && selected?.capabilities?.tools !== true;
  $('#ollama-capability-note').textContent = noTools ? modelOptions?.structuredTools ?
    'Нативные Tools не подтверждены. Включён экспериментальный режим JSON.' :
    'Агентный режим недоступен. Выберите модель с Tools для работы с инструментами.' : '';
  suggest.hidden = !noTools;
  suggest.textContent = compatible ? 'Выбрать ' + compatible.name : 'Предложить qwen3:4b';
  suggest.onclick = () => {
    if (compatible) {
      $('#ollama-model').value = compatible.name;
      $('#ollama-model').onchange();
      return;
    }
    $('#ollama-pull').hidden = false;
    $('#ollama-source').value = 'library';
    $('#ollama-source').onchange();
    $('#ollama-link').value = 'qwen3:4b';
    $('#ollama-link').focus();
  };
  modelDetails.replaceChildren(...details.map(({ name, bytes, quantization, capabilities }) => {
    const size = bytes ? (bytes / 1024 ** 3).toFixed(2) + ' ГБ' : '';
    const supported = capabilities ? ['Tools', 'Thinking', 'Vision'].map((key) =>
      key + ' ' + (capabilities[key.toLowerCase()] ? '✓' : '—')).join(' · ') : 'Возможности неизвестны';
    const template = name.startsWith('hf.co/') && capabilities?.template ?
      capabilities.template.available ? capabilities.template.toolMarkers ? 'Шаблон: есть разметка Tools' :
        'Шаблон: разметка Tools не найдена' : 'Шаблон Ollama не указан' : '';
    const item = element('li', '', [name, quantization, size, supported, template].filter(Boolean).join(' · '));
    const refresh = element('button', '', 'Обновить');
    const remove = element('button', '', 'Удалить');
    refresh.type = remove.type = 'button';
    refresh.onclick = () => pullOllamaModel({ source: 'installed', input: name });
    remove.onclick = () => run(async () => {
      const result = await invoke('engine:delete-model', name);
      $('#engine-note').textContent = result.ok ? 'Модель удалена' : result.error;
      if (result.ok) await loadOllamaModels();
    });
    item.append(' ', refresh, ' ', remove);
    return item;
  }));
  const select = $('#ollama-model');
  select.replaceChildren(new Option('Выберите скачанную модель', '', false, !engine.model),
    ...engine.models.map((model) => new Option(model, model, false, model === engine.model)));
  select.disabled = !engine.models.length;
  if (!engine.models.length && engine.running) $('#engine-note').textContent = 'Чтобы скачать GGUF, нажмите «Добавить модель».';
}
$('#ollama-structured-tools').onchange = () => run(async () => {
  await invoke('engine:ollama-options', { structuredTools: $('#ollama-structured-tools').checked });
  await loadOllamaModels();
});
$('#ollama-update-engine').onclick = () => run(async () => {
  const button = $('#ollama-update-engine');
  const status = $('#ollama-update-status');
  button.disabled = true;
  status.textContent = 'Проверяем и устанавливаем обновление Ollama…';
  try {
    const result = await invoke('engine:update-ollama');
    status.textContent = result.ok ? result.result === 'current' ? 'Уже установлена актуальная версия Ollama.' :
      result.result === 'updated' ? 'Ollama обновлена, модели доступны.' : 'WinGet завершил проверку обновлений Ollama.' : result.error;
  } finally { button.disabled = false; }
});
$('#ollama-add').onclick = () => {
  const form = $('#ollama-pull');
  form.hidden = !form.hidden;
  if (!form.hidden) $('#ollama-link').focus();
};
$('#ollama-cancel').onclick = () => run(() => invoke('engine:cancel-pull'));
subscribe('engine:pull-progress', ({ status, percent }) => {
  const bar = $('#ollama-progress');
  if (percent === null) bar.removeAttribute('value');
  else bar.value = percent;
  $('#ollama-pull-status').textContent = percent === null ? status : status + ' · ' + percent + '%';
});
$('#ollama-source').onchange = () => {
  const library = $('#ollama-source').value === 'library';
  $('#ollama-link-label').textContent = library ? 'Имя и тег модели' : 'Ссылка на Hugging Face';
  $('#ollama-link').type = library ? 'text' : 'url';
  $('#ollama-link').placeholder = library ? 'qwen2.5:3b' : 'https://huggingface.co/автор/модель-GGUF';
};
$('#ollama-pull').onsubmit = (event) => {
  event.preventDefault();
  const input = $('#ollama-link').value.trim();
  if (input) pullOllamaModel($('#ollama-source').value === 'library' ? { source: 'library', input } : input);
};
function pullOllamaModel(link) {
  $('#ollama-pull').hidden = false;
  const button = $('#ollama-download');
  const bar = $('#ollama-progress');
  const cancel = $('#ollama-cancel');
  const status = $('#ollama-pull-status');
  button.disabled = true;
  cancel.hidden = false;
  bar.hidden = false;
  bar.removeAttribute('value');
  status.textContent = 'Подключение к Ollama…';
  run(async () => {
    try {
      const result = await invoke('engine:pull', link);
      status.textContent = result.ok ? 'Модель добавлена. Выберите её в списке «Модель Ollama».' : result.error;
      if (result.ok) await loadOllamaModels();
    } finally {
      button.disabled = false;
      cancel.hidden = true;
      bar.hidden = true;
    }
  });
}
$('#ollama-model').onchange = () => run(async () => {
  const name = $('#ollama-model').value;
  if (!name) return loadOllamaModels();
  const result = await invoke('engine:model', name);
  $('#engine-note').textContent = result.ok ? 'Модель выбрана' : result.error;
  await loadOllamaModels();
});

const engineTemplate = {
  name: '', type: 'wsl', distro: 'Ubuntu-24.04', executable: '', cwd: '', model: '', args: [], env: {},
  host: '127.0.0.1', port: 8003, modelId: '', contextSize: null, readyTimeoutSec: 300, keyRef: '', autoStart: false,
};
const engineForm = $('#engine-profile-form');
const engineJson = $('#engine-profile-json');
const engineKey = $('#engine-profile-key');
const engineFields = ['name', 'type', 'distro', 'executable', 'cwd', 'model', 'host', 'modelId', 'container', 'dockerContext'];
const engineNumbers = ['port', 'contextSize', 'readyTimeoutSec'];
let engineEntries = {};
let appliedEngine = '';
let appliedChanged = false;
let engineRuntime;
let editingEngine = '';
let creatingEngine = null;
let advancedEngine = engineTemplate;
let savedEngineJson = '';
let updatingEngineProfiles = false;
let engineProfilesLoaded = false;

function engineLabel(id) {
  const name = engineEntries[id]?.name || id;
  if (!id) return 'Прежняя конфигурация';
  const comparable = (value) => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
  return Object.values(engineEntries).filter((entry) => comparable(entry.name) === comparable(name)).length > 1
    ? name + ' · ' + id.slice(0, 8) : name;
}

function renderEngineState(status) {
  if (status) engineRuntime = status;
  const e = engineRuntime;
  const live = e?.owned || e?.running || e?.loading;
  const runtime = live ? e.runningProfileId ? engineLabel(e.runningProfileId)
    : (e.owned ? 'Запущен LokalAI, профиль неизвестен' : 'Внешний сервер') + ' · ' + e.host + ':' + e.port
    : e ? 'Движок не запущен или API недоступен' : 'Проверка…';
  $('#engine-profile-state').textContent =
    'Выбран: ' + (creatingEngine ? 'новый профиль' : engineLabel(editingEngine)) +
    ' · Применён: ' + engineLabel(appliedEngine) + (appliedChanged ? ' (есть сохранённые изменения для применения)' : '') +
    ' · Движок: ' + runtime + (e?.model ? ' · ' + e.model : '');
}

function engineDirty() {
  return !!engineKey.value || (editingEngine || creatingEngine) && engineJson.value !== savedEngineJson ||
    !!(editingEngine && engineForm.elements.keyRef.value !== (engineEntries[editingEngine]?.keyRef || ''));
}

function refreshEngineForm() {
  const type = engineForm.elements.type.value;
  for (const label of engineForm.querySelectorAll('[data-engine-types]')) label.hidden = !label.dataset.engineTypes.split(' ').includes(type);
  $('#engine-profile-key-label').hidden = engineForm.elements.keyRef.value !== 'profile';
  $('#engine-profile-dirty').textContent = engineDirty() ? 'Есть несохранённые изменения' : '';
  const locked = !editingEngine && !creatingEngine;
  for (const group of engineForm.querySelectorAll('fieldset')) group.disabled = locked;
  engineJson.disabled = locked;
  for (const action of ['rename', 'duplicate', 'delete', 'compare', 'export']) {
    $('#engine-' + action + '-profile')?.toggleAttribute('disabled', !editingEngine || !!creatingEngine);
  }
  $('#engine-save-key').hidden = !editingEngine || !!creatingEngine;
  $('#engine-save-profile').disabled = locked;
  $('#engine-save-profile').textContent = creatingEngine ? 'Сохранить новый профиль' : 'Сохранить профиль';
  $('#engine-select-profile').disabled = !!creatingEngine || !!engineDirty();
  renderEngineState();
}

function engineJsonText(profile) {
  const { keyRef, ...data } = profile;
  return JSON.stringify(data, null, 2);
}

function showEngineFields(profile) {
  for (const name of [...engineFields, ...engineNumbers]) engineForm.elements[name].value = profile[name] ?? '';
  engineForm.elements.autoStart.checked = profile.autoStart === true;
}

function editEngine(id, draft = null, creation = null) {
  editingEngine = id;
  creatingEngine = creation;
  advancedEngine = { ...engineTemplate, ...(draft || engineEntries[id]) };
  showEngineFields(advancedEngine);
  engineForm.elements.keyRef.value = advancedEngine.keyRef || '';
  engineKey.value = '';
  $('#engine-profile').value = id;
  $('#engine-profile-advanced').open = false;
  engineJson.value = engineJsonText(advancedEngine);
  savedEngineJson = draft ? '' : engineJson.value;
  $('#engine-json-error').textContent = '';
  refreshEngineForm();
}

function parseEngineJson() {
  const source = engineJson.value;
  let data;
  try { data = JSON.parse(source); }
  catch (error) {
    const { line, column } = window.EngineProfileJson.describeJsonError(source, error.message);
    throw new Error('JSON · строка ' + line + ', позиция ' + column + ' · ' + error.message);
  }
  if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error('В JSON ожидается объект профиля');
  if (['apiKey', 'keyRef', 'credentials'].some((key) => Object.hasOwn(data, key))) throw new Error('Для авторизации используйте отдельное поле');
  return data;
}

function syncEngineJsonToForm() {
  try {
    advancedEngine = parseEngineJson();
    showEngineFields(advancedEngine);
    $('#engine-json-error').textContent = '';
    refreshEngineForm();
    return true;
  } catch (error) {
    $('#engine-json-error').textContent = error.message;
    refreshEngineForm();
    return false;
  }
}

function syncEngineFormToJson() {
  try { advancedEngine = parseEngineJson(); }
  catch { syncEngineJsonToForm(); return; }
  for (const name of engineFields) advancedEngine[name] = engineForm.elements[name].value;
  for (const name of engineNumbers) advancedEngine[name] = engineForm.elements[name].value === '' ? null : engineForm.elements[name].valueAsNumber;
  advancedEngine.autoStart = engineForm.elements.autoStart.checked;
  engineJson.value = engineJsonText(advancedEngine);
  refreshEngineForm();
}

function presentEngineProfiles(result, id) {
  engineEntries = result.entries;
  engineProfilesLoaded = true;
  appliedEngine = result.active;
  appliedChanged = result.appliedChanged;
  $('#engine-profile').replaceChildren(new Option('Прежняя конфигурация', ''),
    ...Object.keys(engineEntries).map((key) => new Option(engineLabel(key), key)));
  if (id !== undefined) editEngine(id);
  else {
    $('#engine-profile').value = editingEngine;
    refreshEngineForm();
  }
}

async function loadEngineProfiles() {
  const result = await invoke('engine:profiles');
  if (result?.ok && !engineDirty()) presentEngineProfiles(result, engineProfilesLoaded ? editingEngine : result.active);
}

function discardEngineChanges() {
  return !engineDirty() || window.confirm('Отбросить несохранённые изменения профиля?');
}

$('#engine-profile').onchange = () => {
  const next = $('#engine-profile').value;
  if (discardEngineChanges()) editEngine(next);
  else $('#engine-profile').value = editingEngine;
};
$('#engine-new-profile').onclick = () => {
  if (discardEngineChanges()) { editEngine('', engineTemplate, 'create'); engineForm.elements.name.focus(); }
};
$('#engine-rename-profile').onclick = () => { engineForm.elements.name.focus(); engineForm.elements.name.select(); };
$('#engine-duplicate-profile').onclick = () => {
  if (!editingEngine || !discardEngineChanges()) return;
  const source = engineEntries[editingEngine];
  let copy = source.name.slice(0, 81) + ' (копия)';
  for (let n = 2; Object.values(engineEntries).some(({ name }) => name.toLowerCase() === copy.toLowerCase()); n++) {
    copy = source.name.slice(0, 81) + ' (копия ' + n + ')';
  }
  editEngine(editingEngine, { ...source, name: copy }, 'duplicate');
  engineForm.elements.name.focus();
};
engineForm.oninput = (event) => {
  if (event.target === engineJson) { syncEngineJsonToForm(); return; }
  if ([engineKey, engineForm.elements.keyRef].includes(event.target)) { refreshEngineForm(); return; }
  if (event.target === engineForm.elements.type) {
    const port = engineForm.elements.port;
    if (!port.value || [8003, 11434].includes(port.valueAsNumber)) port.value = event.target.value.includes('ollama') ? 11434 : 8003;
  }
  syncEngineFormToJson();
};

async function updateEngineProfiles(input) {
  if (updatingEngineProfiles) return null;
  updatingEngineProfiles = true;
  try {
    const result = await invoke('engine:profiles', input);
    if (!result.ok) { $('#engine-note').textContent = result.error; return null; }
    return result;
  } finally { updatingEngineProfiles = false; }
}

$('#engine-select-profile').onclick = () => run(async () => {
  const result = await updateEngineProfiles({ action: 'select', id: editingEngine });
  if (!result) return;
  presentEngineProfiles(result, editingEngine);
  $('#engine-note').textContent = 'Профиль применён';
  renderEngineState((await invoke('engine:status')).engine);
  await loadOllamaModels();
});

async function saveEngineProfile(action) {
  let profile;
  if (action === 'credentials' && (!editingEngine || creatingEngine)) return;
  if (action !== 'credentials') {
    if (!syncEngineJsonToForm()) { $('#engine-profile-advanced').open = true; engineJson.focus(); return; }
    profile = { ...advancedEngine, keyRef: engineForm.elements.keyRef.value };
  }
  const keyRef = engineForm.elements.keyRef.value;
  const result = await updateEngineProfiles({ action: action === 'save' ? creatingEngine || 'save' : action,
    id: editingEngine, profile, keyRef, apiKey: keyRef === 'profile' ? engineKey.value : undefined });
  if (!result) return;
  if (action === 'credentials') {
    engineKey.value = '';
    presentEngineProfiles(result);
  } else presentEngineProfiles(result, result.id);
  $('#engine-note').textContent = result.appliedChanged ? 'Профиль сохранён. Примените изменения перед следующим запуском.' : 'Настройки профиля сохранены';
}

engineForm.onsubmit = (event) => {
  event.preventDefault();
  if (editingEngine || creatingEngine) run(() => saveEngineProfile('save'));
};
$('#engine-save-key').onclick = () => run(() => saveEngineProfile('credentials'));
$('#engine-import-profile').onclick = () => run(async () => {
  if (!discardEngineChanges()) return;
  const result = await updateEngineProfiles({ action: 'import' });
  if (result?.imported) editEngine('', result.imported, 'import-profile');
});
$('#engine-export-profile').onclick = () => run(async () => {
  if (editingEngine && window.confirm('Экспортируется сохранённая конфигурация, включая args и env. Проверьте, что они не содержат секретов. Защищённый ключ не включается.')) {
    await updateEngineProfiles({ action: 'export', id: editingEngine });
  }
});

const profileDialog = $('#engine-profile-dialog');
function inspectProfiles(deleting) {
  const id = editingEngine;
  const choice = $('#engine-profile-dialog-choice');
  const alternatives = Object.keys(engineEntries).filter((other) => other !== id);
  $('#engine-profile-dialog-title').textContent = (deleting ? 'Удалить ' : 'Сравнить ') + engineLabel(id);
  const replace = deleting && id === appliedEngine;
  $('#engine-profile-dialog-text').textContent = replace ? 'Примените другой профиль вместо удаляемого.' :
    deleting ? 'Удаление профиля требует подтверждения.' : 'Сравнение сохранённых параметров, включая args и env.';
  choice.replaceChildren(new Option(replace ? 'Прежняя конфигурация' : 'Выберите профиль', ''),
    ...alternatives.map((other) => new Option(engineLabel(other), other)));
  if (!replace) choice.value = alternatives.find((other) => engineEntries[other].name === engineEntries[id].name) || '';
  const label = $('#engine-profile-dialog-choice-label');
  label.hidden = !alternatives.length && !replace;
  label.querySelector('span').textContent = replace ? 'Применить после удаления' : 'Сравнить с';
  $('#engine-delete-confirm').hidden = !deleting;
  choice.onchange = () => {
    const first = engineEntries[id];
    const second = engineEntries[choice.value];
    const fields = Object.keys(first).filter((key) => second && JSON.stringify(first[key]) !== JSON.stringify(second[key]));
    $('#engine-profile-diff').textContent = second
      ? fields.map((key) => key + '\n− ' + JSON.stringify(first[key]) + '\n+ ' + JSON.stringify(second[key])).join('\n\n') ||
        'Параметры совпадают. Значения защищённых ключей не сравниваются.'
      : JSON.stringify(first, null, 2);
  };
  choice.onchange();
  profileDialog.returnValue = 'cancel';
  profileDialog.onclose = () => {
    if (profileDialog.returnValue !== 'confirm' || !deleting) return;
    run(async () => {
      const result = await updateEngineProfiles({ action: 'delete', id, replacement: replace ? choice.value : undefined });
      if (result) presentEngineProfiles(result, result.active);
    });
  };
  profileDialog.showModal();
}
$('#engine-delete-profile').onclick = () => { if (editingEngine && discardEngineChanges()) inspectProfiles(true); };
$('#engine-compare-profiles').onclick = () => { if (editingEngine) inspectProfiles(false); };
editEngine('');

let engineActionFailed = false;
async function engineAction(action) {
  if (['journal', 'auth-diagnostics'].includes(action)) {
    const result = await invoke('engine:' + action);
    if (!result.ok) return notify(result.error || 'Журнал недоступен');
    if (action === 'auth-diagnostics') {
      const routes = { 'local-engine': 'локальный движок', provider: 'провайдер или LAN', ollama: 'Ollama' };
      $('#engine-log').textContent = [
        'Профиль: ' + result.mode + ' · источник ключа: ' + result.credentialSource,
        'Ключ в активной конфигурации: ' + (result.keyConfigured ? 'задан' : 'отсутствует'),
        'Управляемая установка: ' + (result.managed ? 'да' : 'нет'),
        ...result.authenticatedRequests.map(({ route, target, status, authorization }) =>
          routes[target] + ' · ' + route + ' · HTTP ' + status + ' · Authorization: ' + (authorization ? 'передан' : 'отсутствует')),
      ].join('\n');
    } else $('#engine-log').textContent = result.text || 'Для этого режима локального журнала пока нет.';
    $('#engine-log-panel').hidden = false;
    $('#engine-log-panel').open = true;
    show('settings');
    window.SettingsCenter.choose('models');
    return;
  }
  const result = await invoke('engine:' + action);
  engineActionFailed = !result.ok;
  if (result.status) { telemetry.engine(result.status); renderEngineState(result.status); }
  const label = result.ok ? action === 'stop' ? 'Модель остановлена' :
    result.reused && !result.status?.owned ? 'Подключено к уже запущенному серверу' : 'API подтвердил готовность модели' :
    result.error || 'Действие недоступно';
  $('#engine-note').textContent = label;
  notify(label);
  return label;
}
for (const button of document.querySelectorAll('[data-engine-action]')) {
  const quick = element('button', '', button.textContent);
  $('#engine-quick-actions').append(quick);
  quick.dataset.engineAction = button.dataset.engineAction;
  button.onclick = quick.onclick = () => run(async () => {
    $('#engine-quick').open = false;
    await engineAction(button.dataset.engineAction);
  });
}
subscribe('engine:phase', (phase) => {
  if (!phase && engineActionFailed) {
    engineActionFailed = false;
    $('#engine-note').textContent = '';
  }
  if (phase) $('#engine-state').textContent = phase;
  for (const button of document.querySelectorAll('[data-engine-action]')) {
    if (['start', 'stop', 'restart'].includes(button.dataset.engineAction)) button.disabled = Boolean(phase && phase !== 'Ошибка');
  }
});
$('#win-min').onclick = () => run(() => invoke('win:minimize'));
$('#win-close').onclick = () => run(() => invoke('win:close'));
$('#quit').onclick = () => run(async () => {
  if (await ask('Выйти из LokalAI', '', { confirm: 'Выйти' })) await invoke('app:quit');
});

window.addEventListener('pagehide', () => {
  clearTimeout(noticeTimer);
  clearTimeout(progressTimer);
  clearInterval(progressClock);
  for (const dispose of subscriptions) dispose();
  chat.destroy();
  telemetry.destroy();
}, { once: true });

run(async () => {
  const ready = await invoke('app:ready');
  remoteReadOnly = ready.remoteReadOnly !== false;
  remoteChatUrl = ready.remoteChatUrl || '';
  $('#document-setup-card').hidden = !ready.canInstallDocuments;
  $('#document-setup').onclick = () => run(async () => {
    const result = await invoke('documents:setup');
    $('#document-setup-status').textContent = result.ok ? 'Продолжите в окне установки компонентов.' : result.error || 'Установка недоступна.';
  });
  $('#app-version').textContent = ready.version ? 'v' + ready.version : '';
  const catalog = await invoke('settings:catalog');
  window.SettingsCenter.mount({ navigate: show, version: ready.version, catalog: Array.isArray(catalog) ? catalog : [] });
  window.LokalVoice.mount(invoke, voiceCommand);
  showWindowSettings(await invoke('settings:window'));
  displayHistory(ready);
  switching = false;
  syncControls();
  await refreshConversations();
});
run(async () => telemetry.engine((await invoke('engine:status')).engine));
