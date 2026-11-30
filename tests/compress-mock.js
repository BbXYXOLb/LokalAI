'use strict';
// Тесты автоматического сжатия контекста (core/compress.js).
const compress = require('../core/compress');

let pass = 0;
function ok(cond, msg) {
  if (!cond) {
    console.error('FAIL:', msg);
    process.exit(1);
  }
  pass++;
  console.log('ok -', msg);
}

function bigMsgs(n) {
  const out = [];
  for (let i = 1; i <= n; i++) out.push({ role: i % 2 ? 'user' : 'assistant', content: 'сообщение номер ' + i + ' '.repeat(200) });
  return out;
}

(async () => {
  // 1) оценка токенов
  const est = compress.estimateTokens([{ role: 'user', content: 'a'.repeat(300) }]);
  ok(est > 90 && est < 130, 'оценка токенов реалистична (300 симв -> ~100)');
  ok(compress.estimateTokens([]) === 0, 'пустой список -> 0');

  // 2) не сжимаем в пределах бюджета
  const small = bigMsgs(4);
  const r0 = await compress.prepareMessages(small, 100000, {});
  ok(r0.did === false && r0.messages.length === 4, 'в пределах бюджета — без изменений');

  // 3) сжатие с summarizer: старые сообщения -> сводка, последние сохранены
  const big = [{ role: 'system', content: 'Ты помощник' }].concat(bigMsgs(20));
  const calls = [];
  const r = await compress.prepareMessages(big, 500, {
    keepRecent: 4,
    summarizer: async (prompt) => {
      calls.push(prompt);
      return 'СВОДКА: обсуждали 16 сообщений.';
    },
  });
  ok(r.did === true, 'сжатие сработало при превышении бюджета');
  ok(calls.length === 1, 'summarizer вызван один раз');
  ok(calls[0].indexOf('Сожми диалог') === 0, 'промпт для суммаризации корректен');
  // Сводка прибита к ведущему system (отдельное system после начала
  // ломает Jinja-шаблон llama.cpp: «System message must be at the beginning»).
  ok(r.messages[0].role === 'system' && r.messages[0].content.indexOf('Ты помощник') >= 0 && r.messages[0].content.indexOf('СВОДКА') >= 0, 'ведущий system сохранён со сводкой');
  ok(r.messages.filter((m) => m.role === 'system').length === 1, 'ровно одно system-сообщение');
  ok(r.messages.length === 1 + 1 + 4, 'system (со сводкой) + исходный user + последние 4');
  ok(r.messages[r.messages.length - 1].content.indexOf('20') >= 0, 'последнее сообщение сохранено');
  ok(r.after < r.before, 'размер уменьшился: ' + r.before + ' -> ' + r.after);
  ok(r.summary && r.summary.indexOf('СВОДКА') >= 0, 'сводка возвращена');

  // 4) объединение с предыдущей сводкой
  const r2 = await compress.prepareMessages(big, 500, {
    keepRecent: 4,
    existingSummary: 'СТАРЫЕ СВОДКИ',
    summarizer: async (prompt) => {
      ok(prompt.indexOf('СТАРЫЕ СВОДКИ') >= 0, 'предыдущая сводка передана в промпт');
      return 'НОВАЯ СВОДКА';
    },
  });
  ok(r2.messages[0].content.indexOf('НОВАЯ СВОДКА') >= 0, 'новая сводка применена');

  // 4b) Нет ведущего system: сводка — первое и единственное system-сообщение.
  const r2b = await compress.prepareMessages(bigMsgs(20), 500, {
    keepRecent: 4,
    summarizer: async () => 'СВОДКА БЕЗ HEAD',
  });
  ok(r2b.messages[0].role === 'system' && r2b.messages[0].content.indexOf('СВОДКА БЕЗ HEAD') >= 0, 'без head: сводка первым system');
  ok(r2b.messages.filter((m) => m.role === 'system').length === 1, 'без head: ровно одно system');

  // 4c) applySummary напрямую: head получает сводку, без дублирования system.
  const merged = compress.applySummary('СВ', [{ role: 'user', content: 'u' }], [{ role: 'system', content: 'head' }]);
  ok(merged[0].role === 'system' && merged[0].content.indexOf('head') >= 0 && merged[0].content.indexOf('СВ') >= 0, 'applySummary: сводка в head');
  ok(merged.length === 2, 'applySummary: head + keep, без отдельного system');

  // 5) без summarizer — жёсткое урезание (без ошибок)
  const r3 = await compress.prepareMessages(big, 500, { keepRecent: 4, summarizer: null });
  ok(r3.did === true, 'fallback сработал');
  ok(r3.messages.length === 1 + 1 + 4, 'head + исходный user + последние 4');
  ok(r3.messages.every((m) => m.content !== 'СВОДКА: обсуждали 16 сообщений.'), 'без сводки при её отсутствии');

  // 6) summarizer упал — тоже fallback
  const r4 = await compress.prepareMessages(big, 500, {
    keepRecent: 4,
    summarizer: async () => {
      throw new Error('LLM down');
    },
  });
  ok(r4.did === true && r4.messages.length === 1 + 1 + 4, 'ошибка summarizer -> hardTrim');

  // 7) planSplit: только system в начале; первое user-сообщение защищено
  //     (leadUser) и в сжимаемую зону не попадает.
  const p = compress.planSplit([{ role: 'system', content: 's' }, ...bigMsgs(10)], 4);
  ok(p.head.length === 1 && p.leadUser.length === 1 && p.leadUser[0].role === 'user' && p.compress.length === 5 && p.keep.length === 4, 'planSplit корректен (leadUser защищён)');

  // 8) buildSummaryPrompt
  const prompt = compress.buildSummaryPrompt([{ role: 'user', content: 'вопрос' }, { role: 'assistant', content: 'ответ' }], null);
  ok(prompt.indexOf('Пользователь: вопрос') >= 0 && prompt.indexOf('Ассистент: ответ') >= 0, 'промпт содержит диалог');

  // 9) РЕГРЕССИЯ (Jinja «No user query found in messages.»): форма агентной
  //    истории в момент сжатия: [system, user (исходный запрос),
  //    assistant(tool_calls), tool, …]. Единственное user-сообщение НЕ
  //    должно удаляться сжатием: шаблон модели (Qwen3) требует минимум
  //    одного user в запросе, иначе llama.cpp отвечает HTTP 500.
  const agentLike = [
    { role: 'system', content: 'Ты агент' },
    { role: 'user', content: 'исходный запрос' },
  ];
  for (let i = 1; i <= 9; i++) {
    agentLike.push({ role: 'assistant', content: '', tool_calls: [{ id: 'c' + i, type: 'function', function: { name: 't', arguments: '{}' } }] });
    agentLike.push({ role: 'tool', tool_call_id: 'c' + i, content: 'результат '.repeat(200) });
  }
  const r5 = await compress.prepareMessages(agentLike, 100, {
    keepRecent: 2,
    summarizer: async () => 'СВОДКА',
  });
  ok(r5.did === true, 'agent-like: сжатие выполнено');
  ok(r5.messages.some((m) => m && m.role === 'user'), 'agent-like: user-сообщение сохранилось (Jinja)');
  ok(r5.messages.some((m) => m && m.role === 'user' && m.content === 'исходный запрос'), 'agent-like: исходный запрос сохранён');
  ok(r5.messages[0] && r5.messages[0].role === 'system' && r5.messages[1] && r5.messages[1].role === 'user', 'agent-like: system, затем user');

  // 9b) keep-окно накрывает ВСЕ сообщения после исходного запроса:
  //    суммаризировать нечего → список не меняется и summarizer не
  //    вызывается (защитённое user-сообщение не «сжимается» в пустоту).
  let summCalls = 0;
  const r6 = await compress.prepareMessages(
    [
      { role: 'system', content: 's' },
      { role: 'user', content: 'запрос' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 't', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'x'.repeat(2000) },
    ],
    100,
    { keepRecent: 2, summarizer: async () => { summCalls++; return 'СВОДКА'; } }
  );
  ok(r6.did === false && r6.messages.length === 4, 'keep-окно всё: список без изменений');
  ok(summCalls === 0, 'keep-окно всё: summarizer не вызывался');

  console.log(`compress-mock: PASS (${pass} проверок)`);
  process.exit(0);
})().catch((e) => {
  console.error('FAIL:', e && e.stack || e);
  process.exit(1);
});