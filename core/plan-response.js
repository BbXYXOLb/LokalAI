'use strict';

const { isDeepStrictEqual } = require('node:util');

const {parseModelJson, completeEnvelope, arrayOf, unwrap} = require('./structured-response');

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
      copy[key] = arrayOf(copy[key]);
      if (['files','artifacts'].includes(key) && Array.isArray(copy[key])) {
        copy[key] = copy[key].map(item => unwrap(item,'path'));
      }
    }
    if (copy.contracts && typeof copy.contracts.kind === 'string') copy.contracts = [copy.contracts];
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
  if (target.batch) {
    // All paths come from the validator. A bad patch never commits a partial draft.
    const patches = value?.patches;
    if (value && Object.hasOwn(value,'patches') && (!Array.isArray(patches) || !patches.length || patches.length > target.batch.length ||
        Object.keys(value).length !== 1 || new Set(patches.map(p=>p?.field)).size !== patches.length)) {
      throw Object.assign(new Error('Нужны уникальные адресные правки patches'),{field:target.field,kind:'schema'});
    }
    if (Array.isArray(value?.tasks) || Array.isArray(value)) {
      let next = plan;
      const full = planObject(value);
      for (const address of target.batch) {
        const item = full.tasks[address.index];
        if (item?.id !== plan.tasks[address.index]?.id && address.key !== 'id') continue;
        if (!item || !Object.hasOwn(item,address.key)) continue;
        const select = task=>{
          const field = task[address.key];
          const entry = address.pos===undefined ? field : field?.[address.pos];
          return address.property ? entry?.[address.property] : entry;
        };
        const proposed = select(item);
        if (proposed!==undefined && !isDeepStrictEqual(proposed,select(next.tasks[address.index]))) {
          next = applyRepair(next,address,{field:address.field,value:proposed});
        }
      }
      if (!isDeepStrictEqual(plan,next)) return next;
    }
    return (patches || [value]).reduce((next,patch)=>{
      const address = target.batch.find(t=>t.field===patch?.field);
      if (!address) throw Object.assign(new Error('Разрешены только указанные поля'),{field:target.field,kind:'schema'});
      return applyRepair(next,address,patch);
    },plan);
  }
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
function repairTargets(plan,error) {
  const first = repairTarget(plan,error);
  if (!first || first.index === undefined) return first;
  const batch = [first];
  for (const issue of error.issues || []) {
    const next = repairTarget(plan,issue);
    if (!next || next.index === undefined || batch.some(t=>t.field===next.field ||
        (t.base===next.base && (t.pos===undefined || next.pos===undefined)))) continue;
    batch.push(next);
  }
  return batch.length > 1 ? {...first,batch} : first;
}

module.exports = { repairTargets, completeEnvelope, parseModelJson, planObject, repairTarget, applyRepair };
