'use strict';

const fields = {
  budget: [0, 1048576, 0, 'Рабочий бюджет вместе с резервом. 0 — размер контекста сервера.'],
  threshold: [0, 1048576, 0, 'Порог сжатия входа. 0 — 85% доступного входного бюджета.'],
  reserve: [128, 65536, 8192, 'Резерв для генерации внутри рабочего бюджета.'],
  output: [1, 65536, 8192, 'Максимальный размер одного ответа модели.'],
  keep: [1, 1000, 12, 'Последние сообщения при сжатии. Пакеты вызовов сохраняются целиком.'],
  summary: [128, 8192, 1024, 'Максимум токенов на генерацию сводки.'],
  compress: [true, 'Автоматически сводить старые сообщения.'],
  cache: [true, 'Запрашивать переиспользование общего префикса в llama-server.'],
  temperature: [0, 2, 0.7, 'Случайность выбора токенов.'],
  topP: [0, 1, 0.95, 'Накопленная вероятность выборки.'],
  topK: [0, 1000, 40, 'Количество кандидатов. 0 отключает Top K.'],
  minP: [0, 1, 0.05, 'Минимальная вероятность относительно наиболее вероятного токена.'],
  repeatPenalty: [0.1, 3, 1.1, 'Штраф за повторение токенов. 1 отключает штраф.'],
  frequencyPenalty: [-2, 2, 0, 'Штраф с учётом частоты токена.'],
  presencePenalty: [-2, 2, 0, 'Штраф за ранее встречавшийся токен.'],
  seed: [-1, 2147483647, -1, 'Начальное число генератора. −1 — случайное.'],
  thinking: ['auto', 'Управление thinking через шаблон llama-server. Режим «Авто» оставляет выбор серверу.'],
  steps: [1, 1000, 200, 'Максимальное число запросов агента за один ход.'],
  toolChars: [1000, 100000, 20000, 'Сколько символов результата одного инструмента получает модель.'],
  retries: [0, 5, 2, 'Повторы при временных ошибках API или исправлении генерации.'],
  repeatedActions: [true, 'Останавливать повторяющиеся вызовы и циклы инструментов.'],
  repeatedText: [true, 'Останавливать генерацию с многократно повторяющимся фрагментом.'],
  repairJson: [true, 'Запросить исправленный вызов при невалидном или обрезанном JSON.'],
  checkpoints: [true, 'Сохранять историю после законченных пакетов инструментов.'],
};
const integer = new Set(['budget', 'threshold', 'reserve', 'output', 'keep', 'summary', 'topK', 'seed', 'steps', 'toolChars', 'retries']);
const defaults = Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, field.length === 2 ? field[0] : field[2]]));
const presets = {
  fast: { title: 'Быстрый ответ', values: { output: 2048, reserve: 2048, thinking: 'off', steps: 25 } },
  normal: { title: 'Обычное общение', values: {} },
  coding: { title: 'Программирование', values: { temperature: 0.25, output: 8192, reserve: 8192 } },
  long: { title: 'Длительная агентная работа', values: { temperature: 0.3, keep: 28, summary: 2048, steps: 300 } },
  deep: { title: 'Глубокое рассуждение', values: { thinking: 'on', output: 16384, reserve: 16384 } },
  custom: { title: 'Пользовательский профиль', values: {} },
};

function validate(values) {
  const clean = {};
  for (const [name, definition] of Object.entries(fields)) {
    const value = values[name];
    const valid = name === 'thinking' ? ['auto', 'on', 'off'].includes(value) :
      typeof definition[0] === 'boolean' ? typeof value === 'boolean' :
      Number.isFinite(value) && value >= definition[0] && value <= definition[1] && (!integer.has(name) || Number.isInteger(value));
    if (!valid) throw new Error('Проверьте значение: ' + name);
    clean[name] = value;
  }
  if (clean.output > clean.reserve || (clean.budget && clean.reserve + 256 > clean.budget) ||
      (clean.budget && clean.threshold > clean.budget - clean.reserve)) throw new Error('Бюджет должен покрывать резерв и вход; ответ не должен превышать резерв');
  return clean;
}

function read(cfg) {
  const saved = cfg.generation || {};
  const legacy = { ...defaults, steps: cfg.limits?.maxAgentSteps || defaults.steps, toolChars: cfg.limits?.maxToolResultChars || defaults.toolChars };
  let custom;
  try { custom = validate({ ...legacy, ...saved.custom }); } catch { custom = legacy; }
  return { profile: Object.hasOwn(presets, saved.profile) ? saved.profile : 'normal', custom };
}

function resolve(cfg, profile, actual, remote = false) {
  const saved = read(cfg);
  const selected = Object.hasOwn(presets, profile) ? profile : saved.profile;
  const legacy = { ...defaults, steps: cfg.limits?.maxAgentSteps || defaults.steps, toolChars: cfg.limits?.maxToolResultChars || defaults.toolChars };
  const values = selected === 'custom' ? saved.custom : { ...legacy, ...presets[selected].values };
  const capacity = actual || cfg.engine?.contextSize || 32768;
  const budget = Math.min(capacity, values.budget || capacity);
  const minInput = values.budget && values.budget <= capacity ? 256 : Math.min(8192, Math.floor(budget / 2));
  const reserve = Math.min(values.reserve, Math.max(1, budget - minInput));
  const input = Math.max(1, budget - reserve);
  return { ...values, budget, reserve, input, output: Math.min(values.output, reserve),
    threshold: Math.min(input, values.threshold || Math.max(1, Math.floor(input * .85))),
    steps: remote ? Math.min(values.steps, 200) : values.steps };
}

function sampling(values) {
  return { temperature: values.temperature, maxTokens: values.output, topP: values.topP, topK: values.topK,
    minP: values.minP, repeatPenalty: values.repeatPenalty, frequencyPenalty: values.frequencyPenalty,
    presencePenalty: values.presencePenalty, seed: values.seed, thinking: values.thinking, cachePrompt: values.cache,
    detectRepetition: values.repeatedText, reserveTokens: values.reserve };
}

function repeated(text) {
  if (typeof text !== 'string' || text.length < 72) return false;
  const tail = text.slice(-1536);
  const marker = tail.slice(-12);
  for (let index = tail.lastIndexOf(marker, tail.length - 24); index >= 0; index = tail.lastIndexOf(marker, index - 1)) {
    const size = tail.length - 12 - index;
    if (size > 256 || size * 6 > tail.length || index === 0) break;
    if (tail.endsWith(tail.slice(-size).repeat(6))) return true;
  }
  return false;
}

module.exports = { fields, defaults, presets, validate, read, resolve, sampling, repeated };
