'use strict';

const { isDeepStrictEqual } = require('node:util');

// Parse exactly one envelope. Never fish a valid nested task out of broken JSON.
function parseModelJson(input) {
  if (typeof input !== 'string') return input;
  const text = input.trim();
  try { return JSON.parse(text); } catch { /* tolerate prose outside one value */ }
  const start = text.search(/[{[]/);
  const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
  const fragment = start < 0 ? text : text.slice(start, end >= start ? end + 1 : undefined);
  try {
    if (start >= 0 && (/[}\]]/.test(text.slice(0,start)) || /[{[]/.test(text.slice(end+1)))) throw new SyntaxError();
    return JSON.parse(fragment);
  } catch (error) {
    const offset = Number(/position (\d+)/.exec(error.message)?.[1] ?? fragment.length);
    const lines = text.slice(0, Math.max(start,0) + offset).split('\n');
    const reason = /end of JSON|unterminated/i.test(error.message) ? 'незавершённое значение' :
      /after JSON/i.test(error.message) ? 'лишние данные или несколько ответов' :
      /property name/i.test(error.message) ? 'ожидается имя поля в двойных кавычках' : 'ожидается одно корректное значение JSON';
    throw Object.assign(new SyntaxError('JSON, строка ' + lines.length + ', позиция ' + (lines.at(-1).length + 1) + ' — ' + reason),
      { field: 'JSON', kind: 'syntax', expected: 'один полный JSON-объект' });
  }
}

// A token limit can coincide with the last byte of a complete response.
// Never salvage a prefix, a partial fence or an object embedded in prose.
function completeEnvelope(input) {
  const text = input.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*)\r?\n[ \t]*```$/i.exec(text);
  try {
    const value = JSON.parse(fenced ? fenced[1] : text);
    if (value && typeof value === 'object') return value;
  } catch { /* incomplete generation */ }
}

function planObject(input) {
  const raw = parseModelJson(input);
  const plan = Array.isArray(raw) ? { tasks: raw } : raw;
  if (!Array.isArray(plan?.tasks)) return plan;
  return { ...plan, tasks: plan.tasks.map(task => {
    if (!task || typeof task !== 'object' || Array.isArray(task)) return task;
    const copy = { ...task };
    for (const key of ['priority','weight','steps','context','output']) {
      if (typeof copy[key] === 'string' && /^\d{1,7}$/.test(copy[key])) copy[key] = Number(copy[key]);
    }
    for (const key of ['dependencies','inputs','files','artifacts']) {
      if (typeof copy[key] === 'string' && copy[key].trim()) copy[key] = [copy[key]];
    }
    if (copy.criteria && typeof copy.criteria.type === 'string') copy.criteria = [copy.criteria];
    return copy;
  }) };
}

// Only validator paths select a write location. Model output never supplies keys.
function repairTarget(plan, error) {
  if (error?.field === 'decisions' && Array.isArray(plan?.tasks)) return { field:'decisions', key:'decisions' };
  const match = /^tasks\[(\d+)\]\.(id|model|discovery|optionalResearch|priority|weight|title|goal|inputs|dependencies|criteria|covers|contracts|artifacts|files|steps|context|output)(?:\[(\d+)\](?:\.(path|type|text|kind))?)?$/.exec(error?.field);
  if (!match || !Array.isArray(plan?.tasks)) return null;
  const [,index,key,pos,property] = match;
  const task = plan.tasks[index];
  if (!task || typeof task !== 'object' || Array.isArray(task)) return null;
  const base = 'tasks[' + index + '].' + key;
  const target = { index, key, base, field:base, preserveChecks:!!error.preserveChecks };
  if (pos !== undefined && Array.isArray(task[key]) && Object.hasOwn(task[key], pos)) {
    target.pos = Number(pos);
    target.field += '[' + pos + ']';
    const item = task[key][pos];
    if (property && item && typeof item === 'object' && !Array.isArray(item)) {
      target.property = property;
      target.field += '.' + property;
    }
  }
  return target;
}

function applyRepair(plan, target, reply) {
  const value = parseModelJson(reply);
  if (!target) return planObject(value);
  const { field, index, key, pos, property, base } = target;
  const reject = message => { throw Object.assign(new Error(message), { field, kind:'schema' }); };
  const task = index === undefined ? plan : plan.tasks[index];
  let patch;
  let whole = false;
  if (Array.isArray(value) || Array.isArray(value?.tasks)) {
    const full = planObject(value);
    // Keep the existing read-only fallback for a single unresolved file scope.
    if (plan.tasks.length === 1 && ['files','artifacts'].includes(key) &&
        full.tasks.length === 1 && full.tasks[0]?.discovery === true) return full;
    const item = index === undefined ? full : full.tasks[index];
    if (!item || (index !== undefined && item.id !== task.id && key !== 'id') || !Object.hasOwn(item,key)) {
      reject('В ответе нет исправления ' + field);
    }
    patch = item[key];
    whole = true;
  } else {
    if ((value?.field !== field && (!base || value?.field !== base)) ||
        !Object.hasOwn(value, 'value') || Object.keys(value).length !== 2) {
      reject('Ожидается исправление только ' + field);
    }
    patch = value.value;
    whole = value.field === base;
  }
  if (pos !== undefined) {
    if (whole) {
      if (!Array.isArray(patch) || !Object.hasOwn(patch,pos)) reject('Отсутствует элемент ' + field);
      patch = property ? patch[pos]?.[property] : patch[pos];
      if (patch === undefined) reject('Отсутствует поле ' + field);
    }
    const items = task[key].slice();
    items[pos] = property ? { ...items[pos], [property]:patch } : patch;
    patch = items;
  }
  if (target.preserveChecks && (!Array.isArray(patch) ||
      !task.criteria.every(check => patch.some(candidate => isDeepStrictEqual(check,candidate))))) {
    reject('Сохрани все действующие критерии и добавь недостающие проверки');
  }
  const updated = { ...task, [key]:patch };
  const next = index === undefined ? updated : { ...plan, tasks:plan.tasks.with(Number(index), updated) };
  const normalized = planObject(next);
  if (isDeepStrictEqual(plan, normalized)) reject('Поле ' + field + ' осталось без изменений');
  return normalized;
}
module.exports = { completeEnvelope, parseModelJson, planObject, repairTarget, applyRepair };
