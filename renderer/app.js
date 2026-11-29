'use strict';
// Renderer: чат + дашборд. Общение с main-процессом — только через window.api (preload).
// Живой ответ управляет core/chat-turn.js (window.ChatTurn): один активный
// ход, один элемент ответа, идемпотентные терминальные события — повторные
// ответы и «зависший» статус исключены по построению.
const $ = (sel) => document.querySelector(sel);

let messages = []; // история для LLM: [{role, content}]
let generating = false;
let currentConvId = null;
let currentAssistantEl = null;
let currentReasoningEl = null;

const turn = window.ChatTurn.createChatTurnManager();

function addMsg(role, text) {
  const el = document.createElement('div');
  el.className = 'msg ' + role;
  el.textContent = text;
  $('#messages').appendChild(el);
  scrollBottom();
  return el;
}
function scrollBottom() {
  const m = $('#messages');
  m.scrollTop = m.scrollHeight;
}
function setGenerating(g) {
  generating = g;
  $('#btn-send').disabled = g;
  $('#btn-abort').disabled = !g;
}
// Статус-строка — из turn-менеджера (единственный источник истины).
function syncStatus() {
  const st = turn.status();
  if (st === 'reasoning') $('#chat-meta').textContent = 'Думает…';
  else if (st === 'streaming') $('#chat-meta').textContent = 'Генерация…';
}
// Итоговая строка после finalize хода.
function pluralTools(n) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return 'вызов';
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return 'вызова';
  return 'вызовов';
}
function metaFor(t, res) {
  let meta = '';
  if (res && res.aborted) {
    meta = 'Остановлено';
  } else if (res && res.ok) {
    if (res.usage && res.usage.total_tokens != null) meta += res.usage.total_tokens + ' токенов';
    if (res.timing && res.timing.ms != null) meta += (meta ? ', ' : '') + (res.timing.ms / 1000).toFixed(1) + ' с';
    if (res.timing && res.timing.tokPerSec != null) meta += ', ' + res.timing.tokPerSec + ' ток/с';
    if (res.compression && res.compression.did) meta += (meta ? ', ' : '') + 'контекст сжат: ' + res.compression.before + '→' + res.compression.after + ' ток.';
    if (res.agent && res.agent.steps) {
      const nTools = res.agent.steps.filter((s) => s && s.kind === 'tool').length;
      if (nTools) meta += (meta ? ', ' : '') + 'агент: ' + nTools + ' ' + pluralTools(nTools);
    }
  } else if (t && t.error) {
    meta = 'Ошибка: ' + t.error;
  }
  $('#chat-meta').textContent = meta || 'Готово';
}

// ---------- агент (Phase 4): продолжить выполнение + лимит шагов ----------
function setAgentCtrl(visible) {
  $('#agent-ctrl').hidden = !visible;
}
// Повторный ход после «максимум шагов агента» (result.resumable === true).
// Обработка совпадает со send(): один активный ход, один элемент ответа.
async function continueAgent() {
  if (generating) return;
  if (!turn.continue_()) return;
  $('#btn-continue').disabled = true;
  setGenerating(true);
  syncStatus();
  let res = null;
  try {
    res = await window.api.invoke('agent:continue');
    if (res.ok) {
      if (res.content) {
        messages.push({ role: 'assistant', content: res.content });
        addMsg('assistant', res.content);
      }
      turn.done(res);
    } else {
      turn.fail(res.error || 'ошибка', res);
    }
  } catch (e) {
    turn.fail(e && e.message ? e.message : String(e));
  }
  const t = turn.finalize();
  if (t && t.error === 'stopped' && currentAssistantEl) {
    currentAssistantEl.textContent += ' [остановлено]';
  }
  if (currentReasoningEl) currentReasoningEl.classList.add('done');
  currentAssistantEl = null;
  currentReasoningEl = null;
  setGenerating(false);
  $('#btn-continue').disabled = false;
  setAgentCtrl(t && t.resumable === true);
  metaFor(t, res);
}
async function applyAgentLimits() {
  const value = parseInt($('#agent-limits').value, 10);
  if (!value) return;
  const r = await window.api.invoke('agent:limits', { maxAgentSteps: value });
  if (r && !r.ok) $('#chat-meta').textContent = 'Ошибка: ' + (r.error || 'не удалось применить лимит');
}

async function send() {
  const input = $('#input');
  const text = input.value.trim();
  if (!text || generating) return;
  input.value = '';
  currentAssistantEl = null;
  currentReasoningEl = null;
  setAgentCtrl(false);
  addMsg('user', text);
  messages.push({ role: 'user', content: text });
  turn.start(text);
  setGenerating(true);
  syncStatus();
  let res = null;
  try {
    res = await window.api.invoke('chat:send', {
      messages,
      temperature: 0.7,
      maxTokens: 4096,
    });
    if (res.ok) {
      if (res.content) messages.push({ role: 'assistant', content: res.content }); // в т.ч. фрагмент при «Стоп»
      turn.done(res);
    } else if (res.aborted) {
      if (res.content) messages.push({ role: 'assistant', content: res.content });
      turn.stop();
    } else {
      turn.fail(res.error || 'ошибка', res);
    }
  } catch (e) {
    turn.fail(e && e.message ? e.message : String(e));
  }
  const t = turn.finalize();
  if (t && t.error === 'stopped' && currentAssistantEl) {
    currentAssistantEl.textContent += ' [остановлено]';
  }
  if (currentReasoningEl) currentReasoningEl.classList.add('done');
  currentAssistantEl = null;
  currentReasoningEl = null;
  setGenerating(false);
  // «Максимум шагов агента» (res.resumable) — предложить продолжить.
  setAgentCtrl(t && t.resumable === true);
  metaFor(t, res);
  refreshConversations(); // автозаголовок / порядок диалогов
}

function renderEngine(eng) {
  if (!eng) return;
  const stateEl = $('#engine-state');
  if (eng.running && eng.modelLoaded) stateEl.textContent = 'модель загружена';
  else if (eng.running) stateEl.textContent = 'сервер (без модели)';
  else stateEl.textContent = 'выключен';
  $('#engine-model').textContent = eng.model || '—';
  $('#engine-ctx').textContent = eng.ctx ? String(eng.ctx) : '—';
}

function renderDash(snap) {
  const g = snap.gpu;
  if (g && g.ok) {
    $('#vram').textContent = g.memoryUsedMiB + ' / ' + g.memoryTotalMiB + ' МБ';
    $('#temp').textContent = g.tempC + ' °C';
    $('#util').textContent = g.utilPct + ' %';
    $('#power').textContent = g.powerW != null ? g.powerW + ' Вт' : '—';
    $('#status-dot').className = 'dot ok';
  } else if (g) {
    $('#vram').textContent = 'н/д (' + (g.error || '?') + ')';
  }
  renderEngine(snap.engine);
}

function setEngineBusy(text) {
  $('#engine-note').textContent = text;
}
async function engineStart() {
  setEngineBusy('Загрузка модели (может занять несколько минут)…');
  const r = await window.api.invoke('engine:start');
  setEngineBusy(r.ok ? '' : 'Ошибка: ' + r.error);
}
async function engineStop() {
  setEngineBusy('Выгрузка модели…');
  const r = await window.api.invoke('engine:stop');
  setEngineBusy(r.ok ? '' : 'Ошибка: ' + r.error);
}

// ---------- стриминг (данные — из turn-менеджера) ----------
window.api.on('chat:delta', (d) => {
  window.__lastDelta = d.content; // для smoke-теста и отладки
  if (turn.assistantDelta(d.delta)) {
    if (!currentAssistantEl) currentAssistantEl = addMsg('assistant', '');
    const a = turn.activeTurn();
    currentAssistantEl.textContent = a.assistant;
    syncStatus();
    scrollBottom();
  }
});
window.api.on('chat:reasoning', (d) => {
  if (turn.reasoningDelta(d.delta)) {
    if (!currentReasoningEl) currentReasoningEl = addMsg('reasoning', '');
    const a = turn.activeTurn();
    currentReasoningEl.textContent = a.reasoning;
    syncStatus();
    scrollBottom();
  }
});
// Агент (Phase 4): текущая операция — в строку состояния (без изменения хода).
window.api.on('chat:step', (s) => {
  if (!s || !turn.isActive()) return;
  if (s.kind === 'tool') {
    $('#chat-meta').textContent = 'Инструмент ' + (s.step || '') + ': ' + (s.name || '?') + '…';
  } else if (s.kind === 'llm-error') {
    $('#chat-meta').textContent = 'Ошибка LLM';
  }
});
window.api.on('monitor:tick', (snap) => renderDash(snap));

// ---------- история диалогов (SQLite, через main) ----------
function renderHistory(history) {
  turn.reset();
  currentAssistantEl = null;
  currentReasoningEl = null;
  messages = [];
  $('#messages').innerHTML = '';
  for (const m of history || []) {
    if (m.role === 'user') {
      addMsg('user', m.content || '');
      messages.push({ role: 'user', content: m.content || '' });
    } else if (m.role === 'assistant') {
      if (m.reasoning) {
        const r = addMsg('reasoning', m.reasoning);
        r.classList.add('done');
      }
      addMsg('assistant', m.content || '');
      messages.push({ role: 'assistant', content: m.content || '' });
    }
  }
  scrollBottom();
}
async function openConversation(id) {
  if (turn.isActive()) {
    turn.stop();
    turn.finalize();
  }
  const r = await window.api.invoke('conversations:open', id);
  currentConvId = r.current;
  renderHistory(r.messages);
  setGenerating(false);
  setAgentCtrl(false);
  $('#chat-meta').textContent = '';
  refreshConversations();
}
async function refreshConversations() {
  let data;
  try {
    data = await window.api.invoke('conversations:list');
  } catch (e) {
    return;
  }
  if (data.current != null) currentConvId = data.current;
  const el = $('#conv-list');
  el.innerHTML = '';
  for (const c of data.items || []) {
    const item = document.createElement('div');
    item.className = 'item' + (c.id === data.current ? ' active' : '');
    const txt = document.createElement('span');
    txt.className = 'txt';
    txt.textContent = c.title;
    const del = document.createElement('button');
    del.className = 'del';
    del.textContent = '✕';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      window.api.invoke('conversations:delete', c.id).then((r) => {
        refreshConversations();
        if (r && r.current !== currentConvId) openConversation(r.current);
      });
    });
    item.appendChild(txt);
    item.appendChild(del);
    item.addEventListener('click', () => openConversation(c.id));
    el.appendChild(item);
  }
}

// ---------- задачи (включая восстановленные после перезапуска) ----------
async function refreshTasks() {
  let tasks;
  try {
    tasks = await window.api.invoke('tasks:list');
  } catch (e) {
    return;
  }
  const el = $('#tasks-list');
  el.innerHTML = '';
  for (const t of tasks || []) {
    const item = document.createElement('div');
    item.className = 'item st-' + (t.status || 'pending');
    const txt = document.createElement('span');
    txt.className = 'txt';
    txt.textContent = t.title;
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent =
      t.status === 'in_progress' ? 'выполняется' : t.status === 'failed' ? 'ошибка' : t.status === 'done' ? 'готово' : 'ожидает';
    const del = document.createElement('button');
    del.className = 'del';
    del.textContent = '✕';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      window.api.invoke('tasks:delete', t.id).then(refreshTasks);
    });
    item.appendChild(txt);
    item.appendChild(badge);
    item.appendChild(del);
    el.appendChild(item);
  }
}

// ---------- память ----------
async function refreshMemory() {
  let items;
  try {
    items = await window.api.invoke('memory:list', {});
  } catch (e) {
    return;
  }
  const el = $('#memory-list');
  el.innerHTML = '';
  for (const m of items || []) {
    const item = document.createElement('div');
    item.className = 'item';
    const txt = document.createElement('span');
    txt.className = 'txt';
    txt.textContent = m.text;
    const del = document.createElement('button');
    del.className = 'del';
    del.textContent = '✕';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      window.api.invoke('memory:delete', m.id).then(refreshMemory);
    });
    item.appendChild(txt);
    item.appendChild(del);
    el.appendChild(item);
  }
}
async function addMemory() {
  const input = $('#mem-input');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  await window.api.invoke('memory:add', { text, kind: 'fact', importance: 1 });
  refreshMemory();
}

// ---------- инициализация ----------
window.api.invoke('app:ready').then((info) => {
  if (info.modelId) $('#model-name').textContent = info.modelId;
  const hist = info.history || [];
  renderHistory(hist);
  if (!hist.length) {
    addMsg('assistant', 'Привет! Я LokalAI — локальный ИИ-ассистент. Модель работает на твоём компьютере.');
  }
  refreshConversations();
  refreshTasks();
  refreshMemory();
});
window.api.invoke('engine:status').then((s) => renderEngine(s && s.engine));

$('#btn-send').addEventListener('click', send);
$('#input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    send();
  }
});
$('#btn-abort').addEventListener('click', () => window.api.send('chat:abort'));
$('#btn-continue').addEventListener('click', continueAgent);
$('#agent-limits').addEventListener('change', applyAgentLimits);
$('#btn-emergency').addEventListener('click', async () => {
  window.api.send('chat:abort');
  await window.api.invoke('emergency:stop');
  $('#chat-meta').textContent = 'Нажат экстренный стоп';
});
$('#btn-load').addEventListener('click', engineStart);
$('#btn-unload').addEventListener('click', engineStop);
$('#btn-conv-new').addEventListener('click', async () => {
  const r = await window.api.invoke('conversations:new');
  currentConvId = r.current;
  renderHistory([]);
  setGenerating(false);
  setAgentCtrl(false);
  $('#chat-meta').textContent = '';
  addMsg('assistant', 'Новый диалог. Чем помочь?');
  await refreshConversations();
});
$('#mem-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') addMemory();
});
$('#btn-mem-add').addEventListener('click', addMemory);
$('#win-min').addEventListener('click', () => window.api.invoke('win:minimize'));
$('#win-close').addEventListener('click', () => window.api.invoke('win:close'));
