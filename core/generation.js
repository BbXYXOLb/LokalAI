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
// A level is an inference preference. Never put step limits, recovery or
// permission settings here. Old identifiers are accepted only at input boundaries.
const levels = Object.freeze({
  fast: { title:'Быстрое', reasoning:0, thinking:'off', instruction:'Выбери короткий путь. Проверь обязательный результат.' },
  standard: { title:'Стандартное', reasoning:1024, thinking:'auto', instruction:'Проверь результат по требованиям и сообщи о непроверенном.' },
  deep: { title:'Глубокое', reasoning:3072, thinking:'on', instruction:'Сопоставь варианты, проверь зависимости и граничные случаи. Используй наблюдаемые результаты.' },
  maximum: { title:'Максимальное', reasoning:8192, thinking:'on', instruction:'Проверь предположения, интеграцию и сценарии отказа. Проведи доступные регрессионные проверки в пределах задачи и разрешений.' },
});
const legacyLevels = {normal:'standard',coding:'deep',long:'maximum',custom:'standard'};
function levelOf(value, fallback = 'standard') {
  return Object.hasOwn(levels,value) ? value : Object.hasOwn(legacyLevels,value) ? legacyLevels[value] : fallback;
}

function validate(values) {
  const clean = {};
  for (const [name, definition] of Object.entries(fields)) {
    const value = values[name];
    const valid = typeof definition[0] === 'boolean' ? typeof value === 'boolean' :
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
  // Non-destructive projection. Saving changes keeps the previous configuration
  // alongside the new selection so existing installations and checkpoints can load it.
  const level = levelOf(saved.level ?? saved.profile);
  // An inactive legacy custom preset must not disable the running guards.
  if (!saved.level && saved.profile && saved.profile !== 'custom') {
    custom.repeatedActions = custom.repeatedText = true;
  }
  if (!saved.level && saved.profile === 'deep' && !saved.custom) custom.output = custom.reserve = 16384;
  return { level, custom };
}

function resolve(cfg, preference, actual, remote = false) {
  const saved = read(cfg);
  const level = levelOf(preference, saved.level);
  const values = saved.custom;
  const capacity = actual || cfg.engine?.contextSize || 32768;
  const budget = Math.min(capacity, values.budget || capacity);
  const minInput = values.budget && values.budget <= capacity ? 256 : Math.min(8192, Math.floor(budget / 2));
  const reserve = Math.min(values.reserve, Math.max(1, budget - minInput));
  const input = Math.max(1, budget - reserve);
  return { ...values, level, thinking:levels[level].thinking, budget, reserve, input, output: Math.min(values.output, reserve),
    threshold: Math.min(input, values.threshold || Math.max(1, Math.floor(input * .85))),
    steps: remote ? Math.min(values.steps, 200) : values.steps };
}

// Size reasoning separately from the answer. A short action can still need a
// large tool payload. Explicit output, context and safety limits always win.
function effort(values, route, text = '', output = values.output) {
  const level = levels[values.level] || levels.standard;
  const simple = (route === 'chat' || route === 'action') && text.length <= 240;
  const cap = simple ? (route === 'action' ? 128 : 384) : level.reasoning;
  const fraction = {fast:0,standard:.1875,deep:.26,maximum:1/3}[values.level] ?? .1875;
  const tokens = Math.min(level.reasoning, cap, Math.floor(output * fraction));
  return {
    thinking: !tokens ? 'off' : simple ? 'auto' : level.thinking,
    tokens,
    instruction: simple ? levels.fast.instruction : level.instruction,
    maxReasoningBytes: Math.max(1024, tokens * 6),
  };
}

// /props is authoritative for native budgets and template switches. Ollama
// performs its own per-model capability check before mapping thinking.
function inference(effort, capabilities, off = false) {
  const thinking = off ? 'off' : effort.thinking;
  return {
    thinking: capabilities.ollama || capabilities.template ? thinking : 'auto',
    reasoningBudgetTokens: capabilities.budget ? (off ? 0 : effort.tokens) : undefined,
    maxReasoningBytes: capabilities.budget || capabilities.template || capabilities.ollama ? effort.maxReasoningBytes : undefined,
  };
}

// The stage estimate is a starting point. Only settings and measured capacity
// are ceilings. Never infer output size from tool names or prompt keywords.
function initialOutput(values, {goal='',artifacts=[],criteria=[],output=values.output}={}) {
  const size = Math.ceil(goal.length / 3) + artifacts.length * 256 + criteria.length * 128;
  const base = size > 1800 ? 8192 : size > 640 || ['deep','maximum'].includes(values.level) ? 4096 : 2048;
  return Math.min(values.output,output,base);
}

// Shared by the request builders and the final tokenizer check. A requested
// size is an estimate, never a new persistent limit. Never round up a cap.
function allocate(values, {requested, input=0, project, engine, remaining, external}={}) {
  const limits = {generation:values.output, reserve:values.reserve, project, engine, external,
    context:values.budget-input, remaining:remaining-input};
  const caps = Object.fromEntries(Object.entries(limits).filter(([,n])=>Number.isFinite(n)));
  const ceiling = Math.max(0,Math.floor(Math.min(values.output,...Object.values(caps))));
  const output = Math.min(requested ?? ceiling,ceiling);
  return {input,requested:requested ?? ceiling,output,ceiling,caps};
}

function sampling(values) {
  return { temperature: values.temperature, maxTokens: values.output, topP: values.topP, topK: values.topK,
    minP: values.minP, repeatPenalty: values.repeatPenalty, frequencyPenalty: values.frequencyPenalty,
    presencePenalty: values.presencePenalty, seed: values.seed, thinking: values.thinking, cachePrompt: values.cache,
    detectRepetition: values.repeatedText, reserveTokens: values.reserve };
}

module.exports = { fields, defaults, levels, levelOf, allocate, initialOutput, effort, inference, validate, read, resolve, sampling, repeated: require('./generation-loop').repeated };
