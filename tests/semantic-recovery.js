'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAgent } = require('../core/agent');
const missing = { name: 'browser.eval', arguments: { expression: 'window.__yaResults' } };
const call = (name, args, id) => ({ toolCalls: [{ id, name, arguments: args }] });

test('потеря браузерного контекста не приводит к повторному выполнению исчерпанной стратегии', async () => {
  let request = 0;
  let evalCalls = 0;
  const events = [];
  let checkpoint;
  const agent = createAgent({
    tools: {
      openai() { return ['browser.eval', 'data.read'].map((name) => ({ function: { name } })); },
      call(name) {
        if (name === 'browser.eval') {
          evalCalls++;
          return { ok: false, error: 'ReferenceError: variable is not defined' };
        }
        return { ok: true, result: { total: 87, rows: [] } };
      },
    },
    strategies: { save: (state) => { checkpoint = state; }, context: () => ({ datasets: [{ dataset: 'companies', total: 87 }] }) },
    onStep: (event) => events.push(event),
    llm: { async chatComplete(messages) {
      if (++request <= 2) return call(missing.name, missing.arguments, 'call-' + request);
      if (request === 3) {
        assert.match(messages.at(-1).content, /browser-data-unavailable/);
        assert.match(messages.at(-1).content, /87/);
        assert.ok(messages.some(({ content }) => content === 'Не повторяй сбор, сохрани имеющиеся записи'));
        assert.ok(messages.some(({ content }) => content === 'Подготовь частичный отчёт'));
        assert.ok(messages.every(({ role }) => role !== 'tool'));
        return call('data.read', { dataset: 'companies' }, 'check');
      }
      return { content: 'Сохранено 87 организаций. Повторный сбор не потребовался.' };
    } },
  });
  const result = await agent.run({ prompt: 'Подготовь частичный отчёт', history: [{ role: 'user', content: 'Не повторяй сбор, сохрани имеющиеся записи' }] });
  assert.equal(result.ok, true);
  assert.equal(evalCalls, 1);
  assert.equal(events.find(({ kind }) => kind === 'strategy-recovery').origin, 'tool-strategy');
  assert.equal(checkpoint.entries[0].reason, 'browser-data-unavailable');
  assert.deepEqual(checkpoint.completed.map(({ tool, outcome, total }) => ({ tool, outcome, total })),
    [{ tool: 'data.read', outcome: 'confirmed', total: 87 }]);
  assert.doesNotMatch(JSON.stringify(checkpoint), /__yaResults/);
});

test('переформулированные рассуждения при неизменном состоянии запускают одно перепланирование', async () => {
  const paraphrases = [
    'Переменная window исчезла при смене вкладки; если записи недоступны, остаётся заново собрать результаты.',
    'После навигации контекст страницы уничтожен, JavaScript variable missing, возможно повторить сбор.',
    'Данные временной переменной браузера потеряны. Другую вкладку открыть нельзя; придётся искать записи снова.',
    'После переключения страницы значение window больше не существует. Вкладка недоступна, попробую заново собрать.',
  ];
  let requests = 0;
  const observed = [];
  const agent = createAgent({
    tools: { openai: () => [], call() {} },
    strategies: {},
    onIncomplete: () => 'Результаты отсутствуют, нужны факты',
    onStep: (event) => observed.push(event),
    llm: { async chatComplete(messages) {
      if (requests >= 2) assert.ok(messages.some(({ content }) => content === 'Сохранить доступный результат'));
      return { content: 'Проверяю состояние.', reasoning: paraphrases[requests++] };
    } },
  });
  const result = await agent.run({ prompt: 'Сохранить доступный результат' });
  assert.equal(result.reason, 'semantic-loop');
  assert.equal(requests, 4);
  assert.equal(observed.filter(({ kind }) => kind === 'strategy-recovery').length, 1);
  assert.equal(observed.find(({ kind }) => kind === 'strategy-recovery').origin, 'model-reasoning');
});
