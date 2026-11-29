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
  ok(r.messages.length === 1 + 4, 'system (со сводкой) + последние 4 сообщения');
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
  ok(r3.messages.length === 1 + 4, 'head + последние 4');
  ok(r3.messages.every((m) => m.content !== 'СВОДКА: обсуждали 16 сообщений.'), 'без сводки при её отсутствии');

  // 6) summarizer упал — тоже fallback
  const r4 = await compress.prepareMessages(big, 500, {
    keepRecent: 4,
    summarizer: async () => {
      throw new Error('LLM down');
    },
  });
  ok(r4.did === true && r4.messages.length === 1 + 4, 'ошибка summarizer -> hardTrim');

  // 7) planSplit: только system в начале
  const p = compress.planSplit([{ role: 'system', content: 's' }, ...bigMsgs(10)], 4);
  ok(p.head.length === 1 && p.compress.length === 6 && p.keep.length === 4, 'planSplit корректен');

  // 8) buildSummaryPrompt
  const prompt = compress.buildSummaryPrompt([{ role: 'user', content: 'вопрос' }, { role: 'assistant', content: 'ответ' }], null);
  ok(prompt.indexOf('Пользователь: вопрос') >= 0 && prompt.indexOf('Ассистент: ответ') >= 0, 'промпт содержит диалог');

  console.log(`compress-mock: PASS (${pass} проверок)`);
  process.exit(0);
})().catch((e) => {
  console.error('FAIL:', e && e.stack || e);
  process.exit(1);
});