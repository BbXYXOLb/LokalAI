'use strict';
// Тесты агентного цикла (core/agent.js) с фейковым LLM и инструментами.
// Без Electron, без сети, без модели.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createAgent } = require('../core/agent');
const { createRegistry } = require('../core/tools/registry');

function makeTools() {
  const store = { files: {} };
  const reg = createRegistry();
  const defs = {
    'fs.write': async (args) => {
      store.files[args.path] = args.content;
      return { ok: true, path: args.path };
    },
    'fs.read': async (args) => ({ content: store.files[args.path] || '' }),
    'big': async () => ({ data: 'x'.repeat(30000) }),
    'repeat': async () => ({ r: 'const' }),
    'alt': async () => ({ r: 'const' }),
    'boom': async () => {
      throw new Error('внутренняя ошибка инструмента');
    },
  };
  for (const n of Object.keys(defs)) {
    reg.register({
      name: n,
      description: n,
      inputSchema: { type: 'object', properties: {} },
      run: defs[n],
    });
  }
  return { reg, store };
}

function tc(id, name, args) {
  return { id, name, arguments: args };
}

// Скриптованный фейк LLM: список ответов, каждый либо {toolCalls:[...]}, либо {content}.
function scriptedLlm(script) {
  const calls = [];
  let i = 0;
  return {
    calls,
    chatComplete: async (messages, opts) => {
      calls.push({ messages: messages.slice(), opts });
      const step = i < script.length ? script[i] : { content: 'скрипт закончился' };
      i++;
      if (step.throw) throw new Error(step.throw);
      return {
        content: step.content || '',
        reasoning: '',
        usage: step.usage || { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        toolCalls: step.toolCalls || null,
      };
    },
  };
}

async function main() {
  // 1) Happy path: tool call → result → финальный ответ.
  {
    const { reg, store } = makeTools();
    const llm = scriptedLlm([
      { toolCalls: [tc('1', 'fs.write', { path: 'a.txt', content: 'hello' })] },
      { content: 'Готово: файл создан' },
    ]);
    const steps = [];
    const agent = createAgent({
      llm,
      tools: reg,
      safety: { maxSameActionRepeats: 3, maxLoops: 25 },
      limits: { maxAgentSteps: 10, maxToolResultChars: 20000 },
      onStep: (s) => steps.push(s),
    });
    const r = await agent.run({ prompt: 'создай файл' });
    assert.ok(r.ok, 'happy: ok');
    assert.strictEqual(r.reason, 'done', 'happy: reason done');
    assert.ok(r.content.includes('файл создан'), 'happy: content');
    assert.strictEqual(r.steps.length, 1, 'happy: 1 шаг');
    assert.strictEqual(r.steps[0].kind, 'tool', 'happy: kind tool');
    assert.strictEqual(r.steps[0].name, 'fs.write', 'happy: инструмент');
    assert.ok(r.steps[0].ok, 'happy: инструмент ok');
    assert.ok(store.files['a.txt'] === 'hello', 'happy: файл записан');
    assert.strictEqual(r.llmCalls, 2, 'happy: 2 вызова LLM');
    assert.strictEqual(r.usage.total_tokens, 30, 'happy: usage суммируется');
    const lastMsgs = llm.calls[1].messages;
    const toolMsg = lastMsgs[lastMsgs.length - 1];
    assert.strictEqual(toolMsg.role, 'tool', 'happy: tool-роль');
    assert.strictEqual(toolMsg.tool_call_id, '1', 'happy: tool_call_id');
    assert.ok(toolMsg.content.includes('"ok":true'), 'happy: tool-результат');
    // OpenAI-формат tool_calls в истории (llama.cpp не парсит flat-формат).
    const asstMsg = lastMsgs[lastMsgs.length - 2];
    assert.strictEqual(asstMsg.role, 'assistant', 'happy: assistant-роль');
    assert.ok(asstMsg.tool_calls && asstMsg.tool_calls.length === 1, 'happy: tool_calls в истории');
    assert.strictEqual(asstMsg.tool_calls[0].type, 'function', 'happy: type=function');
    assert.strictEqual(asstMsg.tool_calls[0].function.name, 'fs.write', 'happy: function.name');
    assert.strictEqual(typeof asstMsg.tool_calls[0].function.arguments, 'string', 'happy: arguments строкой');
    assert.strictEqual(asstMsg.tool_calls[0].id, '1', 'happy: id совпадает с tool_call_id');
    assert.strictEqual(llm.calls[0].messages[0].role, 'system', 'happy: system');
    assert.ok(Array.isArray(llm.calls[0].opts.tools) && llm.calls[0].opts.tools.length > 0, 'happy: tools в запросе');
    assert.ok(steps.some((s) => s.kind === 'tool'), 'happy: onStep tool');
    assert.ok(steps.some((s) => s.kind === 'final' && s.ok === true), 'happy: onStep final');
    console.log('ok   - agent: happy path');
  }

  // 2) История передаётся (history перед user-сообщением).
  {
    const { reg } = makeTools();
    const llm = scriptedLlm([{ content: 'ок' }]);
    const agent = createAgent({ llm, tools: reg });
    await agent.run({ prompt: 'вопрос', history: [{ role: 'user', content: 'ранее' }, { role: 'assistant', content: 'ответ' }] });
    const msgs = llm.calls[0].messages;
    assert.strictEqual(msgs[msgs.length - 1].content, 'вопрос', 'history: последнее — новый вопрос');
    assert.strictEqual(msgs[msgs.length - 2].content, 'ответ', 'history: порядок сохранён');
    console.log('ok   - agent: history');
  }

  // 2b) Ведущий system в history (после сжатия контекста) сливается в одно
  //     system-сообщение — иначе llama.cpp: «System message must be at the
  //     beginning» (HTTP 500).
  {
    const { reg } = makeTools();
    const llm = scriptedLlm([{ content: 'ок' }]);
    const agent = createAgent({ llm, tools: reg });
    await agent.run({
      prompt: 'вопрос',
      history: [{ role: 'system', content: 'СВОДКА: старая часть' }, { role: 'user', content: 'ранее' }, { role: 'assistant', content: 'ответ' }],
    });
    const msgs = llm.calls[0].messages;
    assert.strictEqual(msgs[0].role, 'system', 'sysmerge: system первым');
    assert.ok(msgs[0].content.indexOf('СВОДКА: старая часть') >= 0, 'sysmerge: сводка в system');
    assert.strictEqual(msgs.filter((m) => m.role === 'system').length, 1, 'sysmerge: ровно одно system');
    assert.strictEqual(msgs[1].role, 'user', 'sysmerge: user после system');
    console.log('ok   - agent: ведущий system из history слит в один');
  }

  // 3) Ошибка инструмента → agent продолжает (модель видит ошибку).
  {
    const { reg } = makeTools();
    const llm = scriptedLlm([
      { toolCalls: [tc('1', 'boom', {})] },
      { content: 'исправил' },
    ]);
    const agent = createAgent({ llm, tools: reg });
    const r = await agent.run({ prompt: 't' });
    assert.ok(r.ok, 'tool-error: ok');
    assert.ok(!r.steps[0].ok && /внутренняя ошибка инструмента/.test(r.steps[0].result), 'tool-error: шаг с ошибкой');
    const toolMsg = llm.calls[1].messages[llm.calls[1].messages.length - 1];
    assert.ok(toolMsg.content.includes('внутренняя ошибка инструмента'), 'tool-error: модель видит ошибку');
    console.log('ok   - agent: ошибка инструмента');
  }

  // 4) Неизвестный инструмент → continues.
  {
    const { reg } = makeTools();
    const llm = scriptedLlm([
      { toolCalls: [tc('1', 'nope', {})] },
      { content: 'ок' },
    ]);
    const agent = createAgent({ llm, tools: reg });
    const r = await agent.run({ prompt: 't' });
    assert.ok(r.ok, 'unknown-tool: ok');
    assert.ok(/неизвестный/.test(r.steps[0].result), 'unknown-tool: ошибка в шаге');
    console.log('ok   - agent: неизвестный инструмент');
  }

  // 5) Обрезка результата инструмента.
  {
    const { reg } = makeTools();
    const llm = scriptedLlm([
      { toolCalls: [tc('1', 'big', {})] },
      { content: 'ок' },
    ]);
    const agent = createAgent({ llm, tools: reg, limits: { maxToolResultChars: 5000 } });
    await agent.run({ prompt: 't' });
    const toolMsg = llm.calls[1].messages[llm.calls[1].messages.length - 1];
    assert.ok(toolMsg.content.length < 6000, 'truncate: длина ограничена');
    assert.ok(/обрезано/.test(toolMsg.content), 'truncate: пометка');
    console.log('ok   - agent: truncation результата');
  }

  // 6) loop-guard: одно и то же действие 4 раза подряд → same-action-repeated.
  {
    const { reg } = makeTools();
    const llm = scriptedLlm([
      { toolCalls: [tc('1', 'repeat', { i: 1 })] },
      { toolCalls: [tc('2', 'repeat', { i: 1 })] },
      { toolCalls: [tc('3', 'repeat', { i: 1 })] },
      { toolCalls: [tc('4', 'repeat', { i: 1 })] },
      { content: 'не должен дойти' },
    ]);
    const agent = createAgent({ llm, tools: reg, safety: { maxSameActionRepeats: 3, maxLoops: 25 } });
    const r = await agent.run({ prompt: 't' });
    assert.ok(!r.ok, 'guard: не ok');
    assert.strictEqual(r.reason, 'same-action-repeated', 'guard: reason');
    assert.strictEqual(r.steps.length, 4, 'guard: 4 действия');
    assert.ok(r.steps[3].guard && r.steps[3].guard.ok === false, 'guard: вердикт в шаге');
    console.log('ok   - agent: loop-guard same-action');
  }

  // 7) loop-guard: повторяющийся результат (мягкий сигнал) — аннотация, цикл жив.
  {
    // maxSameActionRepeats=10, maxSameResultRepeats=3: одно и то же действие
    // с тем же результатом 4 раза подряд → repeated-result (мягкий, ok=true),
    // а hard-stop (same-action) пока не сработал.
    const { reg } = makeTools();
    const llm = scriptedLlm([
      { toolCalls: [tc('1', 'repeat', {})] },
      { toolCalls: [tc('2', 'repeat', {})] },
      { toolCalls: [tc('3', 'repeat', {})] },
      { toolCalls: [tc('4', 'repeat', {})] },
      { content: 'остановился' },
    ]);
    const agent = createAgent({ llm, tools: reg, safety: { maxSameActionRepeats: 10, maxSameResultRepeats: 3, maxLoops: 25 } });
    const r = await agent.run({ prompt: 't' });
    assert.ok(r.ok, 'soft-signal: цикл завершился');
    assert.strictEqual(r.steps.length, 4, 'soft-signal: 4 действия');
    assert.ok(r.steps[3].guard && r.steps[3].guard.reason === 'repeated-result' && r.steps[3].guard.ok === true, 'soft-signal: вердикт repeated-result');
    const lastTool = llm.calls[4].messages[llm.calls[4].messages.length - 1];
    assert.ok(/\[loop-guard:/.test(lastTool.content), 'soft-signal: аннотация в tool-сообщении');
    console.log('ok   - agent: loop-guard repeated-result (мягкий)');
  }

  // 8) maxAgentSteps: модель всё время вызывает инструменты.
  //    Действия с прогрессом (каждый раз новый результат) — loop-guard
  //    такое не зацикливанием не считает, сработает только лимит шагов.
  {
    const { reg } = makeTools();
    const llm = scriptedLlm([
      { toolCalls: [tc('1', 'fs.write', { path: 'a1.txt', content: '1' })] },
      { toolCalls: [tc('2', 'fs.write', { path: 'a2.txt', content: '2' })] },
      { toolCalls: [tc('3', 'fs.write', { path: 'a3.txt', content: '3' })] },
      { toolCalls: [tc('4', 'fs.write', { path: 'a4.txt', content: '4' })] },
      { toolCalls: [tc('5', 'fs.write', { path: 'a5.txt', content: '5' })] },
      { content: 'не должен дойти' },
    ]);
    const agent = createAgent({ llm, tools: reg, limits: { maxAgentSteps: 5 }, safety: { maxLoops: 50, maxSameActionRepeats: 10 } });
    const r = await agent.run({ prompt: 't' });
    assert.ok(!r.ok, 'max-steps: не ok');
    assert.strictEqual(r.reason, 'max-steps', 'max-steps: reason');
    assert.strictEqual(r.llmCalls, 5, 'max-steps: ровно 5 вызовов');
    console.log('ok   - agent: maxAgentSteps');
  }

  // 9) Ошибка LLM → reason llm-error, ok=false, без исключения.
  {
    const { reg } = makeTools();
    const llm = scriptedLlm([{ throw: 'сервер недоступен' }]);
    const agent = createAgent({ llm, tools: reg });
    const r = await agent.run({ prompt: 't' });
    assert.ok(!r.ok, 'llm-error: не ok');
    assert.strictEqual(r.reason, 'llm-error', 'llm-error: reason');
    assert.ok(/сервер недоступен/.test(r.steps[r.steps.length - 1].error), 'llm-error: текст в шаге');
    console.log('ok   - agent: llm-error');
  }

  // 10) Abort до старта → aborted (LLM не вызывался).
  {
    const { reg } = makeTools();
    const llm = scriptedLlm([{ content: 'не должен' }]);
    const controller = new AbortController();
    controller.abort();
    const agent = createAgent({ llm, tools: reg, signal: controller.signal });
    const r = await agent.run({ prompt: 't' });
    assert.ok(!r.ok, 'abort: не ok');
    assert.strictEqual(r.reason, 'aborted', 'abort: reason');
    assert.strictEqual(r.llmCalls, 0, 'abort: LLM не вызывался');
    console.log('ok   - agent: abort');
  }

  // 11) Abort во время выполнения (после первого tool-ответа модели).
  {
    const { reg } = makeTools();
    const controller = new AbortController();
    let callNo = 0;
    const llm = {
      chatComplete: async () => {
        callNo++;
        if (callNo === 1) return { content: '', toolCalls: [tc('1', 'alt', {})], usage: null };
        controller.abort(); // отмена между первым tool-результатом и вторым вызовом
        return { content: '', toolCalls: [tc('2', 'repeat', {})], usage: null };
      },
    };
    const agent = createAgent({ llm, tools: reg, signal: controller.signal });
    const r = await agent.run({ prompt: 't' });
    assert.ok(!r.ok, 'abort-mid: не ok');
    assert.strictEqual(r.reason, 'aborted', 'abort-mid: reason');
    assert.strictEqual(r.llmCalls, 2, 'abort-mid: два вызова LLM');
    console.log('ok   - agent: abort посреди цикла');
  }

  // 12) РЕГРЕССИЯ (длинная задача): сжатие ВНУТРИ цикла. До фикса
  //     (`const messages` + `messages = prepared.messages`) цикл падал
  //     TypeError: Assignment to constant variable, как только оценка
  //     токенов превышала бюджет (реальные длинные задачи).
  {
    const { reg } = makeTools();
    const llm = scriptedLlm([
      { toolCalls: [tc('1', 'big', {})] },
      { toolCalls: [tc('2', 'big', {})] },
      { content: 'готово: сжатие применено' },
    ]);
    let compressed = '';
    const agent = createAgent({
      llm,
      tools: reg,
      limits: { maxAgentSteps: 10 },
      compression: { budgetTokens: 100, summarizer: async () => 'СВОДКА-РЕГРЕСС' },
      onCompressed: (s) => {
        compressed = s;
      },
    });
    const r = await agent.run({ prompt: 'длинная задача' });
    assert.ok(r.ok, 'comp-inloop: ok');
    assert.strictEqual(r.reason, 'done', 'comp-inloop: reason done');
    assert.ok(r.compression && r.compression.did === true, 'comp-inloop: сжатие выполнено');
    assert.ok(r.compression.after < r.compression.before, 'comp-inloop: контекст уменьшился');
    assert.ok(compressed.indexOf('СВОДКА-РЕГРЕСС') >= 0, 'comp-inloop: onCompressed вызван');
    assert.strictEqual(llm.calls.length, 3, 'comp-inloop: 3 вызова модели');
    // В финальном запросе сводка прижата к ЕДИНСТВЕННому ведущему system,
    // а сжатая часть истории убрана.
    const lastMsgs = llm.calls[2].messages;
    assert.strictEqual(lastMsgs[0].role, 'system', 'comp-inloop: system первым');
    assert.ok(lastMsgs[0].content.indexOf('СВОДКА-РЕГРЕСС') >= 0, 'comp-inloop: сводка в system');
    assert.ok(lastMsgs.length < 6, 'comp-inloop: история сжата');
    console.log('ok   - agent: сжатие внутри цикла (длинная задача)');
  }

  // 13) Сжатие внутри цикла: summarizer упал → hardTrim (fallback),
  //     цикл продолжает работу без ошибки.
  {
    const { reg } = makeTools();
    const llm = scriptedLlm([
      { toolCalls: [tc('1', 'big', {})] },
      { toolCalls: [tc('2', 'big', {})] },
      { content: 'готово' },
    ]);
    const agent = createAgent({
      llm,
      tools: reg,
      limits: { maxAgentSteps: 10 },
      compression: { budgetTokens: 100, summarizer: async () => { throw new Error('summarizer недоступен'); } },
    });
    const r = await agent.run({ prompt: 't' });
    assert.ok(r.ok, 'comp-fallback: ok');
    assert.strictEqual(r.reason, 'done', 'comp-fallback: done');
    assert.ok(r.compression && r.compression.did === true, 'comp-fallback: сжатие выполнено (hardTrim)');
    assert.strictEqual(llm.calls.length, 3, 'comp-fallback: 3 вызова модели');
    console.log('ok   - agent: сжатие без summarizer (fallback)');
  }

  // 14) Неожидаленная ошибка ВНУТРИ цикла → reason 'agent-error', полный
  //     stack trace в локальный журнал, исключение НЕ уходит наружу.
  {
    const { reg } = makeTools();
    const logFile = path.join(os.tmpdir(), 'lokalai-agent-errors-' + process.pid + '.log');
    try {
      fs.rmSync(logFile, { force: true });
    } catch (e) {
      /* ignore */
    }
    const prevEnv = process.env.LOKALAI_ERRORS_FILE;
    process.env.LOKALAI_ERRORS_FILE = logFile;
    try {
      // Сообщение, чей getter content роняет ошибку при оценке токенов
      // (имитация бага в вспомогательной функции внутри цикла).
      const exploding = { role: 'user' };
      Object.defineProperty(exploding, 'content', {
        get() {
          throw new Error('взрыв в оценке токенов (репро)');
        },
      });
      const llm = scriptedLlm([{ content: 'не должен дойти' }]);
      const agent = createAgent({
        llm,
        tools: reg,
        compression: { budgetTokens: 100, summarizer: async () => 'сводка' },
      });
      const r = await agent.run({ prompt: 't', history: [exploding] });
      assert.ok(!r.ok, 'agent-error: не ok');
      assert.strictEqual(r.reason, 'agent-error', 'agent-error: reason');
      assert.ok(/взрыв в оценке токенов/.test(r.error || ''), 'agent-error: текст в результате');
      assert.strictEqual(llm.calls.length, 0, 'agent-error: модель не вызывалась');
      assert.ok(r.steps.some((s) => s.kind === 'agent-error'), 'agent-error: шаг в steps');
      const logged = fs.readFileSync(logFile, 'utf8');
      assert.ok(logged.indexOf('взрыв в оценке токенов (репро)') >= 0, 'errorlog: сообщение');
      assert.ok(/\[agent\]/.test(logged), 'errorlog: тег agent');
      assert.ok(/\bat /.test(logged), 'errorlog: полный stack trace');
      console.log('ok   - agent: неожиданная ошибка → agent-error + журнал');
    } finally {
      if (prevEnv == null) delete process.env.LOKALAI_ERRORS_FILE;
      else process.env.LOKALAI_ERRORS_FILE = prevEnv;
      try {
        fs.rmSync(logFile, { force: true });
      } catch (e) {
        /* ignore */
      }
    }
  }

  // 15) РЕГРЕССИЯ (Jinja «No user query found in messages.», data/errors.log,
  //     11-й шаг): длинная агентная задача + сжатие внутри цикла. Единственное
  //     user-сообщение в истории — исходный запрос; keep-окно (последние
  //     assistant/tool-блоки) не должно вытеснить его из запроса к модели.
  //     Фейковый LLM эмулирует Jinja-шаблон модели: нет user в messages →
  //     бросает то же исключение, что и llama.cpp (HTTP 500).
  {
    const { reg } = makeTools();
    let bigN = 0;
    // Результат каждый раз РАЗНЫЙ (прогресс) — loop-guard не останавливает;
    // объёмный вывод вынуждает сжатие срабатывать на каждом шаге.
    reg.register({
      name: 'big2',
      description: 'big2',
      inputSchema: { type: 'object', properties: {} },
      run: async () => ({ step: ++bigN, data: 'x'.repeat(30000) }),
    });
    const script = [];
    for (let i = 1; i <= 10; i++) script.push({ toolCalls: [tc('c' + i, 'big2', {})] });
    script.push({ content: 'готово: длинная задача' });
    const jinjaLlm = {
      calls: [],
      chatComplete: async (messages) => {
        jinjaLlm.calls.push({ messages: messages.slice() });
        if (!messages.some((m) => m && m.role === 'user')) {
          throw new Error('HTTP 500: Jinja Exception: No user query found in messages.');
        }
        const step = jinjaLlm.calls.length <= script.length ? script[jinjaLlm.calls.length - 1] : { content: 'скрипт закончился' };
        return {
          content: step.content || '',
          reasoning: '',
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          toolCalls: step.toolCalls || null,
        };
      },
    };
    const agent = createAgent({
      llm: jinjaLlm,
      tools: reg,
      limits: { maxAgentSteps: 20 },
      compression: { budgetTokens: 100, summarizer: async () => 'СВОДКА' },
    });
    const r = await agent.run({ prompt: 'длинная задача с инструментами' });
    assert.ok(r.ok, 'jinja-reg: ok (reason=' + r.reason + ')');
    assert.strictEqual(r.reason, 'done', 'jinja-reg: reason done');
    assert.strictEqual(r.llmCalls, 11, 'jinja-reg: 11 вызовов LLM (10 tool-раундов + финал)');
    assert.ok(r.compression && r.compression.did === true, 'jinja-reg: сжатие выполнялось');
    // Jinja-инвариант: в КАЖДОМ запросе к модели есть user-сообщение.
    for (let i = 0; i < jinjaLlm.calls.length; i++) {
      assert.ok(jinjaLlm.calls[i].messages.some((m) => m && m.role === 'user'), 'jinja-reg: user есть в запросе #' + (i + 1));
    }
    // Исходный пользовательский запрос сохранён в финальном запросе.
    const lastMsgs = jinjaLlm.calls[jinjaLlm.calls.length - 1].messages;
    assert.ok(lastMsgs.some((m) => m && m.role === 'user' && m.content === 'длинная задача с инструментами'), 'jinja-reg: исходный запрос сохранён');
    assert.strictEqual(lastMsgs[0].role, 'system', 'jinja-reg: system первым');
    assert.strictEqual(lastMsgs[1].role, 'user', 'jinja-reg: user сразу после system');
    console.log('ok   - agent: сжатие не теряет user-запрос (Jinja regression)');
  }

  // 16) Параллельная партия: все инструменты партии read-only
  //     (parallel: true, limits.maxConcurrentTools=4) → выполняются
  //     одновременно (Promise.all); нумерация шагов и привязка
  //     tool_call_id сохраняются (ARCHITECTURE.md §5, §8).
  {
    const { reg } = makeTools();
    let running = 0;
    let maxRunning = 0;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    for (const n of ['ro1', 'ro2', 'ro3']) {
      reg.register({
        name: n,
        description: n,
        parallel: true,
        inputSchema: { type: 'object', properties: {} },
        run: async () => {
          running += 1;
          maxRunning = Math.max(maxRunning, running);
          await sleep(50);
          running -= 1;
          return { tool: n };
        },
      });
    }
    const llm = scriptedLlm([
      { toolCalls: [tc('1', 'ro1', {}), tc('2', 'ro2', {}), tc('3', 'ro3', {})] },
      { content: 'готово' },
    ]);
    const agent = createAgent({ llm, tools: reg, limits: { maxAgentSteps: 10, maxConcurrentTools: 4 } });
    const r = await agent.run({ prompt: 't' });
    assert.ok(r.ok, 'parallel: ok');
    assert.strictEqual(r.reason, 'done', 'parallel: done');
    assert.strictEqual(maxRunning, 3, 'parallel: 3 инструмента одновременно');
    assert.strictEqual(r.steps.length, 3, 'parallel: 3 шага');
    assert.ok(r.steps.every((s) => s.parallel === true), 'parallel: флаг parallel в шагах');
    // Номер шага фиксируется ПОСЛЕ await в runTool: все шаги партии
    // получают финальный номер партии (stepNo++ в map() синхронный).
    assert.ok(r.steps.every((s) => s.step === 3), 'parallel: финальный номер партии');
    assert.deepStrictEqual(r.steps.map((s) => s.name).sort(), ['ro1', 'ro2', 'ro3'], 'parallel: все три отработали');
    // tool-сообщения в истории привязаны к нужным tool_call_id.
    const byId = {};
    for (const m of llm.calls[1].messages) {
      if (m.role === 'tool') byId[m.tool_call_id] = m.content;
    }
    assert.strictEqual(Object.keys(byId).length, 3, 'parallel: 3 tool-сообщения');
    assert.ok(byId['1'].includes('ro1'), 'parallel: id 1 → ro1');
    assert.ok(byId['2'].includes('ro2'), 'parallel: id 2 → ro2');
    assert.ok(byId['3'].includes('ro3'), 'parallel: id 3 → ro3');
    console.log('ok   - agent: параллельная партия read-only инструментов');
  }

  // 17) Смешанная партия (ro + fs.write — мутация) → последовательное
  //     выполнение: мутационные инструменты в параллель не попадают.
  {
    const { reg } = makeTools();
    let running = 0;
    let maxRunning = 0;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    reg.register({
      name: 'mix-ro',
      description: 'mix-ro',
      parallel: true,
      inputSchema: { type: 'object', properties: {} },
      run: async () => {
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        await sleep(40);
        running -= 1;
        return { tool: 'mix-ro' };
      },
    });
    const llm = scriptedLlm([
      { toolCalls: [tc('1', 'mix-ro', {}), tc('2', 'fs.write', { path: 'mixed.txt', content: 'x' })] },
      { content: 'готово' },
    ]);
    const agent = createAgent({ llm, tools: reg, limits: { maxAgentSteps: 10, maxConcurrentTools: 4 } });
    const r = await agent.run({ prompt: 't' });
    assert.ok(r.ok, 'mixed: ok');
    assert.strictEqual(maxRunning, 1, 'mixed: максимум одновременных = 1');
    assert.ok(r.steps.every((s) => s.parallel === false), 'mixed: parallel=false');
    assert.deepStrictEqual(r.steps.map((s) => s.name), ['mix-ro', 'fs.write'], 'mixed: порядок');
    console.log('ok   - agent: мутация в партии → последовательный режим');
  }

  // 18) maxConcurrentTools не задан → 1 (legacy-поведение: последовательно).
  {
    const { reg } = makeTools();
    let running = 0;
    let maxRunning = 0;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    for (const n of ['def1', 'def2']) {
      reg.register({
        name: n,
        description: n,
        parallel: true,
        inputSchema: { type: 'object', properties: {} },
        run: async () => {
          running += 1;
          maxRunning = Math.max(maxRunning, running);
          await sleep(30);
          running -= 1;
          return { tool: n };
        },
      });
    }
    const llm = scriptedLlm([
      { toolCalls: [tc('1', 'def1', {}), tc('2', 'def2', {})] },
      { content: 'готово' },
    ]);
    const agent = createAgent({ llm, tools: reg, limits: { maxAgentSteps: 10 } });
    const r = await agent.run({ prompt: 't' });
    assert.ok(r.ok, 'default: ok');
    assert.strictEqual(maxRunning, 1, 'default: maxConcurrentTools=1 → последовательно');
    console.log('ok   - agent: maxConcurrentTools по умолчанию = 1 (последовательно)');
  }

  // 19) Партия больше maxConcurrentTools → последовательное выполнение.
  {
    const { reg } = makeTools();
    let running = 0;
    let maxRunning = 0;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    for (const n of ['cap1', 'cap2', 'cap3']) {
      reg.register({
        name: n,
        description: n,
        parallel: true,
        inputSchema: { type: 'object', properties: {} },
        run: async () => {
          running += 1;
          maxRunning = Math.max(maxRunning, running);
          await sleep(20);
          running -= 1;
          return { tool: n };
        },
      });
    }
    const llm = scriptedLlm([
      { toolCalls: [tc('1', 'cap1', {}), tc('2', 'cap2', {}), tc('3', 'cap3', {})] },
      { content: 'готово' },
    ]);
    const agent = createAgent({ llm, tools: reg, limits: { maxAgentSteps: 10, maxConcurrentTools: 2 } });
    const r = await agent.run({ prompt: 't' });
    assert.ok(r.ok, 'cap: ok');
    assert.strictEqual(maxRunning, 1, 'cap: 3 > maxConcurrentTools=2 → последовательно');
    assert.ok(r.steps.every((s) => s.parallel === false), 'cap: parallel=false');
    console.log('ok   - agent: партия больше maxConcurrentTools → последовательно');
  }

  // 20) maxAgentTokens: по умолчанию 4096, явное значение, clamp 256..32768
  //     (потолок генерации передаётся каждому LLM-вызову хода).
  {
    const { reg } = makeTools();
    async function firstMaxTokens(limits) {
      const llm = scriptedLlm([{ content: 'ок' }]);
      const agent = createAgent({ llm, tools: reg, limits });
      const r = await agent.run({ prompt: 't' });
      assert.ok(r.ok, 'maxTokens: ok');
      return llm.calls[0].opts.maxTokens;
    }
    assert.strictEqual(await firstMaxTokens({ maxAgentSteps: 5 }), 4096, 'maxTokens: default 4096');
    assert.strictEqual(await firstMaxTokens({ maxAgentSteps: 5, maxAgentTokens: 2048 }), 2048, 'maxTokens: явное');
    assert.strictEqual(await firstMaxTokens({ maxAgentSteps: 5, maxAgentTokens: 100 }), 256, 'maxTokens: clamp вниз 256');
    assert.strictEqual(await firstMaxTokens({ maxAgentSteps: 5, maxAgentTokens: 100000 }), 32768, 'maxTokens: clamp вверх 32768');
    console.log('ok   - agent: maxAgentTokens (default 4096, clamp 256..32768)');
  }

  // 21) Параллельные метаданные через обёртку tools.meta() (путь
  //     main/workspace.js): у самого инструмента НЕТ parallel-флага —
  //     meta() говорит parallel: true → параллельная партия.
  {
    const { reg } = makeTools();
    let running = 0;
    let maxRunning = 0;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    for (const n of ['meta1', 'meta2']) {
      reg.register({
        name: n,
        description: n,
        inputSchema: { type: 'object', properties: {} },
        run: async () => {
          running += 1;
          maxRunning = Math.max(maxRunning, running);
          await sleep(30);
          running -= 1;
          return { tool: n };
        },
      });
    }
    const wrapper = {
      call: (n, a) => reg.call(n, a),
      openai: () => reg.openai(),
      meta: (n) => {
        const t = reg.get(n);
        return t ? { name: t.name, description: t.description, parallel: true } : null;
      },
    };
    const llm = scriptedLlm([
      { toolCalls: [tc('1', 'meta1', {}), tc('2', 'meta2', {})] },
      { content: 'готово' },
    ]);
    const agent = createAgent({ llm, tools: wrapper, limits: { maxAgentSteps: 10, maxConcurrentTools: 4 } });
    const r = await agent.run({ prompt: 't' });
    assert.ok(r.ok, 'meta: ok');
    assert.strictEqual(maxRunning, 2, 'meta: параллельная партия через tools.meta()');
    assert.ok(r.steps.every((s) => s.parallel === true), 'meta: parallel=true в шагах');
    console.log('ok   - agent: параллельные метаданные через tools.meta()');
  }
}

main().then(
  () => {
    console.log('AGENT-MOCK PASS');
    process.exit(0);
  },
  (e) => {
    console.error('AGENT-MOCK FAIL:', e && e.stack ? e.stack : e);
    process.exit(1);
  }
);