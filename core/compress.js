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
// Инвариант Jinja (Qwen3-шаблон модели): в запросе к модели ДОЛЖНО быть
// минимум одно user-сообщение, иначе llama.cpp отвечает HTTP 500
// «No user query found in messages». В агентном цикле ЕДИНСТВЕННОЕ user
// сообщение — исходный запрос (остальное assistant/tool), а keep-окно
// состоит из последних tool-блоков. Если бы исходный запрос попадал в
// сжимаемую среднюю зону, он бы исчезал. Поэтому ПЕРВОЕ user-сообщение
// сразу после ведущих system (leadUser) НИКОГДА не сжимается — как head
// и keep. Если при этом суммаризировать нечего (compress пуст) — список
// не меняется и summarizer не вызывается.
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
    chars += Array.isArray(m.content)
      ? m.content.reduce((sum, part) => sum + (part?.type === 'image_url' ? 512 * CHARS_PER_TOKEN : textLen(part?.text)), 0)
      : textLen(m.content);
    if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
    if (m.reasoning) chars += textLen(m.reasoning);
  }
  return Math.ceil(chars / CHARS_PER_TOKEN) + n * MSG_OVERHEAD;
}

function isSystem(m) {
  return m && m.role === 'system';
}

// Разбивает messages на [head, leadUser, compress, keep].
// head — ведущие system-сообщения (не сжимаются), leadUser — ПЕРВОЕ
// user-сообщение сразу после head (не сжимается: это исходный запрос,
// без него Jinja-шаблон модели бросит «No user query found in messages»),
// keep — последние keepRecent сообщений (не сжимаются), compress —
// всё среднее.
function planSplit(messages, keepRecent, protect) {
  const keep = keepRecent || 6;
  const head = [];
  let i = 0;
  while (i < messages.length && isSystem(messages[i])) {
    head.push(messages[i]);
    i++;
  }
  const rest = messages.slice(i);
  const leadUser = rest.length > 0 && rest[0] && rest[0].role === 'user' ? [rest[0]] : [];
  const body = leadUser.length > 0 ? rest.slice(1) : rest;
  if (body.length <= keep) {
    return { head, leadUser, compress: [], keep: body };
  }
  let start = body.length - keep;
  while (start > 0 && body[start]?.role === 'tool') start--;
  const old = body.slice(0, start);
  const protectedMessages = protect ? old.filter(protect) : [];
  return { head, leadUser: [...leadUser, ...protectedMessages], compress: protect ? old.filter((m) => !protect(m)) : old, keep: body.slice(start) };
}

// Нужно ли сжимать?
function needsCompression(messages, budgetTokens) {
  return estimateTokens(messages) > budgetTokens;
}

// Промпт для суммаризации (на русском, модель — та же).
function buildSummaryPrompt(oldMessages, existingSummary, summaryTokens) {
  const lines = (oldMessages || [])
    .map((m) => {
      const who = m.role === 'user' ? 'Пользователь' : m.role === 'assistant' ? 'Ассистент' : m.role === 'tool' ? 'Результат инструмента' : m.role || 'system';
      return `${who}: ${textLen(m.content) ? m.content : m.tool_calls ? JSON.stringify(m.tool_calls) : '(пусто)'}`;
    })
    .join('\n');
  const prev = existingSummary ? `\nПредшествующая сводка (объедини с новой):\n${existingSummary}\n` : '';
  return (
    'Сожми диалог ниже в краткую сводку (не более ' + (summaryTokens ? summaryTokens * CHARS_PER_TOKEN : 1500) + ' символов): ' +
    'ключевые факты, решения, открытые вопросы, имена/пути/числа. ' +
    'Ответ — только текст сводки, без комментариев.' +
    prev +
    '\n\n---\n' +
    lines
  );
}

// Применяет сводку: head (ведущие system) + сводка + leadUser + keep.
// Сводка прибивается К ПОСЛЕДНЕМУ head-сообщению — отдельное system-сообщение
// после начала диалога ломает Jinja-шаблон модели (llama.cpp:
// «System message must be at the beginning», HTTP 500).
// Если head пуст — сводка идёт первым system-сообщением.
// leadUser (первое user-сообщение) остаётся между head и keep — без
// него Jinja-шаблон модели бросит «No user query found in messages».
function applySummary(summary, keep, head, leadUser) {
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
  for (const m of leadUser || []) out.push(m);
  // Справа — последние keepRecent; сохраняем ВСЕ поля сообщения (у агента в
  // keep-части могут быть assistant tool_calls и tool-сообщения —
  // tool_calls/tool_call_id не должны теряться, иначе llama.cpp не свяжет
  // вызовы с результатами).
  for (const m of keep || []) out.push(m);
  return out;
}

// Жёсткое урезание (fallback без summarizer): head + leadUser + последние
// keepRecent.
function hardTrim(messages, keepRecent) {
  const p = planSplit(messages, keepRecent);
  return p.head.concat(p.leadUser || [], p.keep);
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
  const plan = planSplit(messages, keepRecent, opts?.protect);
  // Суммаризировать нечего: keep-окно накрывает всё, что не защищено
  // (head + leadUser), а user-запрос трогать нельзя — список не меняем и
  // summarizer не вызываем.
  if (plan.compress.length === 0) {
    return { messages, did: false, deferred: true, summary: existingSummary, before, after: before };
  }
  const marker = '\n\nСводка предыдущей части разговора:\n';
  const trailingHead = plan.head.at(-1);
  const markerIndex = opts?.preserveOnFailure ? trailingHead?.content?.indexOf(marker) : -1;
  let previous = existingSummary;
  if (markerIndex >= 0) {
    previous = trailingHead.content.slice(markerIndex + marker.length);
    plan.head[plan.head.length - 1] = { ...trailingHead, content: trailingHead.content.slice(0, markerIndex) };
  }
  const oldPart = plan.head.concat(plan.leadUser || [], plan.compress);
  let summary = existingSummary || '';
  let usedSummary = false;
  if (summarizer && oldPart.length > 0) {
    try {
      summary = (await summarizer(buildSummaryPrompt(plan.compress, previous, opts?.summaryTokens))) || '';
      usedSummary = !!summary;
    } catch (e) {
      usedSummary = false;
    }
  }
  if (usedSummary && opts?.summaryTokens) summary = summary.slice(0, opts.summaryTokens * CHARS_PER_TOKEN);
  if (!usedSummary && opts?.preserveOnFailure) return { messages, did: false, summary: existingSummary, before, after: before };
  let out;
  if (usedSummary) {
    out = applySummary(summary, plan.keep, plan.head, plan.leadUser);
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