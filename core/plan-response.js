'use strict';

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

// Only a path supplied by our validator may be patched. Never evaluate a model path.
function repairTarget(plan, error) {
  const match = /^tasks\[(\d+)\]\.(priority|weight|title|goal|inputs|dependencies|criteria|covers|contracts|artifacts|files|steps|context|output)(?:\[\d+\]|\.|$)/.exec(error?.field);
  if (!match || !plan?.tasks?.[match[1]] || typeof plan.tasks[match[1]] !== 'object') return null;
  const [,index,key] = match;
  return { index, key, field: 'tasks[' + index + '].' + key };
}

function applyRepair(plan, target, reply) {
  const value = parseModelJson(reply);
  if (!target) return planObject(value);
  // Some providers ignore the compact response instruction. Retain the
  // unaffected tasks. A standalone discovery is separately validated read-only.
  if (Array.isArray(value) || Array.isArray(value?.tasks)) {
    const full = planObject(value);
    if (full.tasks.length === 1 && full.tasks[0]?.discovery === true) return full;
    const item = full.tasks[target.index];
    if (item && item.id === plan.tasks[target.index].id && Object.hasOwn(item, target.key)) {
      return applyRepair(plan, target, { field:target.field, value:item[target.key] });
    }
  }
  if (value?.field !== target.field || !Object.hasOwn(value, 'value') || Object.keys(value).length !== 2) {
    throw Object.assign(new Error('Ожидается исправление только ' + target.field), { field: target.field, kind: 'schema' });
  }
  const tasks = plan.tasks.slice();
  tasks[target.index] = { ...tasks[target.index], [target.key]: value.value };
  return planObject({ ...plan, tasks });
}
module.exports = { completeEnvelope, parseModelJson, planObject, repairTarget, applyRepair };
