'use strict';
// Автоматическое сжатие контекста до достижения лимита токенов.
//
// Стратегия (без второй модели — см. ARCHITECTURE.md §4):
//   1) оценка размера запроса (эвристика: ~3 символа = 1 токен);
//   2) если оценка превышает бюджет — старые сообщения (кроме последних
//      keepRecent и ведущего system-сообщения) суммируются одним запросом
//      к основной модели (summarizer, injectable — в тестах mock);
//   3) если summarizer недоступен/ошибся — жёсткое урезание:
//      удаляем старые сообщения, последние keepRecent сохраняем.
//
// Чистые функции + UMD: тестируется в Node без Electron.

// ~3 символа на токен для смешанного ru/en текста (с запасом).
const CHARS_PER_TOKEN = 3;
const MSG_OVERHEAD = 8; // role/marks на сообщение

function textLen(s) {
  return typeof s === 'string' ? s.length : 0;
}

// Оценка токенов для списка сообщений [{role, content}].
function estimateTokens(messages) {
  let chars = 0;
  let n = 0;
  for (const m of messages || []) {
    n++;
    chars += textLen(m.content);
    if (m.reasoning) chars += textLen(m.reasoning);
  }
  return Math.ceil(chars / CHARS_PER_TOKEN) + n * MSG_OVERHEAD;
}

function isSystem(m) {
  return m && m.role === 'system';
}

// Разбивает messages на [head, compress, keep].
// head — ведущие system-сообщения (не сжимаются), keep — последние
// keepRecent сообщений (не сжимаются), compress — всё среднее.
function planSplit(messages, keepRecent) {
  const keep = keepRecent || 6;
  const head = [];
  let i = 0;
  while (i < messages.length && isSystem(messages[i])) {
    head.push(messages[i]);
    i++;
  }
  const rest = messages.slice(i);
  if (rest.length <= keep) {
    return { head, compress: [], keep: rest };
  }
  return { head, compress: rest.slice(0, rest.length - keep), keep: rest.slice(rest.length - keep) };
}

// Нужно ли сжимать?
function needsCompression(messages, budgetTokens) {
  return estimateTokens(messages) > budgetTokens;
}

// Промпт для суммаризации (на русском, модель — та же).
function buildSummaryPrompt(oldMessages, existingSummary) {
  const lines = (oldMessages || [])
    .map((m) => {
      const who = m.role === 'user' ? 'Пользователь' : m.role === 'assistant' ? 'Ассистент' : m.role === 'tool' ? 'Результат инструмента' : m.role || 'system';
      return `${who}: ${textLen(m.content) ? m.content : '(пусто)'}`;
    })
    .join('\n');
  const prev = existingSummary ? `\nПредшествующая сводка (объедини с новой):\n${existingSummary}\n` : '';
  return (
    'Сожми диалог ниже в краткую сводку (не более 1500 символов): ' +
    'ключевые факты, решения, открытые вопросы, имена/пути/числа. ' +
    'Ответ — только текст сводки, без комментариев.' +
    prev +
    '\n\n---\n' +
    lines
  );
}

// Применяет сводку: head (ведущие system) + сводка + keep.
// Сводка прибивается К ПОСЛЕДНЕМУ head-сообщению — отдельное system-сообщение
// после начала диалога ломает Jinja-шаблон модели (llama.cpp:
// «System message must be at the beginning», HTTP 500).
// Если head пуст — сводка идёт первым system-сообщением.
function applySummary(summary, keep, head) {
  const out = [];
  const summaryText = 'Сводка предыдущей части разговора:\n' + summary;
  const h = head || [];
  if (h.length > 0) {
    for (let i = 0; i < h.length; i++) {
      out.push(i === h.length - 1 ? { ...h[i], content: h[i].content + '\n\n' + summaryText } : { ...h[i] });
    }
  } else if (summary) {
    out.push({ role: 'system', content: summaryText });
  }
  // Справа — последние keepRecent; сохраняем ВСЕ поля сообщения (у агента в
  // keep-части могут быть assistant tool_calls и tool-сообщения —
  // tool_calls/tool_call_id не должны теряться, иначе llama.cpp не свяжет
  // вызовы с результатами).
  for (const m of keep || []) out.push({ ...m, content: m.content });
  return out;
}

// Жёсткое урезание (fallback без summarizer): head + последние keepRecent.
function hardTrim(messages, keepRecent) {
  const p = planSplit(messages, keepRecent);
  return p.head.concat(p.keep);
}

// Главный async-вход: возвращает { messages, did, summary, before, after }.
// summarizer: async (prompt) => string (текст сводки).
// При ошибке summarizer — hardTrim (диалог продолжается, без потерь лимита).
async function prepareMessages(messages, budgetTokens, opts) {
  const keepRecent = (opts && opts.keepRecent) || 6;
  const summarizer = opts && opts.summarizer;
  const existingSummary = (opts && opts.existingSummary) || null;
  const before = estimateTokens(messages);
  if (!needsCompression(messages, budgetTokens)) {
    return { messages, did: false, summary: existingSummary, before, after: before };
  }
  const plan = planSplit(messages, keepRecent);
  const oldPart = plan.head.concat(plan.compress);
  let summary = existingSummary || '';
  let usedSummary = false;
  if (summarizer && oldPart.length > 0) {
    try {
      summary = (await summarizer(buildSummaryPrompt(plan.compress, existingSummary))) || '';
      usedSummary = !!summary;
    } catch (e) {
      usedSummary = false;
    }
  }
  let out;
  if (usedSummary) {
    out = applySummary(summary, plan.keep, plan.head);
  } else {
    out = hardTrim(messages, keepRecent);
  }
  const after = estimateTokens(out);
  return { messages: out, did: true, summary: usedSummary ? summary : null, before, after };
}

module.exports = {
  CHARS_PER_TOKEN,
  estimateTokens,
  planSplit,
  needsCompression,
  buildSummaryPrompt,
  applySummary,
  hardTrim,
  prepareMessages,
};

if (typeof window !== 'undefined') {
  window.Compress = module.exports;
}