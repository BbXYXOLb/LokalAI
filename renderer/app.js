'use strict';
// Renderer: чат + дашборд. Общение с main-процессом — только через window.api (preload).
const $ = (sel) => document.querySelector(sel);

let messages = [];
let generating = false;
let currentAssistantEl = null;
let currentReasoningEl = null;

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

async function send() {
  const input = $('#input');
  const text = input.value.trim();
  if (!text || generating) return;
  input.value = '';
  addMsg('user', text);
  messages.push({ role: 'user', content: text });
  setGenerating(true);
  currentReasoningEl = null;
  currentAssistantEl = null;
  $('#chat-meta').textContent = 'Подключение…';
  try {
    const res = await window.api.invoke('chat:send', {
      messages,
      temperature: 0.7,
      maxTokens: 4096,
    });
    if (res.ok) {
      messages.push({ role: 'assistant', content: res.content });
      const t = res.timing || {};
      let meta = '';
      if (res.usage && res.usage.total_tokens != null) meta += res.usage.total_tokens + ' токенов';
      if (t.ms != null) meta += (meta ? ', ' : '') + (t.ms / 1000).toFixed(1) + ' с';
      if (t.tokPerSec != null) meta += ', ' + t.tokPerSec + ' ток/с';
      $('#chat-meta').textContent = meta;
    } else if (res.aborted) {
      if (currentAssistantEl) currentAssistantEl.textContent += ' [остановлено]';
      else if (currentReasoningEl) currentReasoningEl.textContent += ' [остановлено]';
      $('#chat-meta').textContent = 'Остановлено';
    } else {
      if (currentAssistantEl) {
        currentAssistantEl.textContent += (currentAssistantEl.textContent ? '\n' : '') + '[Ошибка: ' + res.error + ']';
      }
      $('#chat-meta').textContent = 'Ошибка: ' + res.error;
      $('#status-dot').className = 'dot err';
    }
  } catch (e) {
    $('#chat-meta').textContent = 'Ошибка: ' + (e && e.message ? e.message : e);
    $('#status-dot').className = 'dot err';
  } finally {
    if (currentReasoningEl) currentReasoningEl.classList.add('done');
    currentAssistantEl = null;
    currentReasoningEl = null;
    setGenerating(false);
  }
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

window.api.on('chat:delta', (d) => {
  window.__lastDelta = d.content; // для smoke-теста и отладки
  if (!currentAssistantEl) currentAssistantEl = addMsg('assistant', '');
  currentAssistantEl.textContent = d.content;
  $('#chat-meta').textContent = 'Генерация…';
  scrollBottom();
});
window.api.on('chat:reasoning', (d) => {
  if (!currentReasoningEl) {
    currentReasoningEl = addMsg('reasoning', '');
    $('#chat-meta').textContent = 'Думает…';
  }
  currentReasoningEl.textContent = d.content;
  scrollBottom();
});
window.api.on('monitor:tick', (snap) => renderDash(snap));

window.api.invoke('app:ready').then((info) => {
  if (info.modelId) $('#model-name').textContent = info.modelId;
  addMsg('assistant', 'Привет! Я LokalAI — локальный ИИ-ассистент. Модель работает на твоём компьютере.');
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
$('#btn-emergency').addEventListener('click', async () => {
  window.api.send('chat:abort');
  await window.api.invoke('emergency:stop');
  $('#chat-meta').textContent = 'Нажат экстренный стоп';
});
$('#btn-load').addEventListener('click', engineStart);
$('#btn-unload').addEventListener('click', engineStop);
$('#win-min').addEventListener('click', () => window.api.invoke('win:minimize'));
$('#win-close').addEventListener('click', () => window.api.invoke('win:close'));
