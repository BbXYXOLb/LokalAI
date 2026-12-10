'use strict';

const { randomUUID } = require('node:crypto');
const { validate, effective } = require('./engine-profiles');
const credentials = require('./engine-credentials');

const nameKey = (name) => name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();

function change(config, input, { protect = credentials.protect, owned = false } = {}) {
  const saved = config.engineProfiles || {};
  const entries = { ...saved.entries };
  const secrets = { ...saved.credentials };
  const { action, apiKey } = input;
  let { id } = input;
  let active = saved.active || '';
  let legacy = saved.legacy;
  let engine = config.engine;
  const requireEntry = (key) => {
    if (typeof key !== 'string' || !Object.hasOwn(entries, key)) throw new Error('Профиль отсутствует. Обновите список.');
    return entries[key];
  };
  const apply = (next, deleting = false) => {
    if (next) requireEntry(next);
    if (owned && (next !== active || !sameLaunch(entries[next], engine.profile))) throw new Error('Сначала остановите движок, запущенный LokalAI.');
    if (!active) legacy = engine;
    else {
      legacy = { ...legacy };
      const movesToProtectedKey = next === active && entries[next].keyRef === 'profile';
      if (!movesToProtectedKey && credentials.legacyAllowed(engine.profile || requireEntry(active)) && engine.apiKey) {
        legacy.apiKey = engine.apiKey;
      }
    }
    active = next;
    engine = next ? effective(entries[next], legacy) : legacy;
    if (!next) legacy = undefined;
    if (!deleting) id = next;
  };

  if (action === 'select') {
    if (typeof id !== 'string') throw new Error('Выберите профиль');
    if (id !== active || (id && !sameConfiguration(entries[id], engine.profile))) apply(id);
  } else if (action === 'delete') {
    requireEntry(id);
    if (id === active) {
      if (typeof input.replacement !== 'string' || input.replacement === id) throw new Error('Выберите другой профиль или прежнюю конфигурацию.');
      apply(input.replacement, true);
    }
    delete entries[id];
    delete secrets[id];
    id = active;
  } else if (['create', 'import', 'duplicate', 'save', 'credentials'].includes(action)) {
    const source = ['duplicate', 'save', 'credentials'].includes(action) ? requireEntry(id) : null;
    const originalId = id;
    if (['create', 'import', 'duplicate'].includes(action)) id = randomUUID();
    let value = input.profile;
    if (action === 'duplicate') value = input.profile || { ...source, name: input.name };
    if (action === 'credentials') value = { ...source, keyRef: input.keyRef };
    if (action === 'import') value = { ...value, keyRef: value?.keyRef === 'profile' && !apiKey ? '' : value?.keyRef };
    const profile = validate(value);
    if ((!source || id !== originalId || nameKey(source.name) !== nameKey(profile.name)) &&
        Object.entries(entries).some(([key, entry]) => key !== id && nameKey(entry.name) === nameKey(profile.name))) {
      throw new Error('Профиль с таким названием уже существует. Выберите уникальное название.');
    }
    if (action === 'duplicate' && secrets[originalId]) secrets[id] = secrets[originalId];
    if (apiKey) {
      if (profile.keyRef !== 'profile') throw new Error('Выберите отдельный защищённый ключ для профиля');
      secrets[id] = protect(apiKey);
    }
    if (profile.keyRef === 'profile' && !secrets[id]) throw new Error('Введите API-ключ профиля');
    entries[id] = profile;
    if (id === active && action === 'credentials') {
      const current = engine.profile || source;
      const applied = validate({ ...current, keyRef: profile.keyRef });
      engine = { ...engine, profile: applied, apiKey: credentials.legacyAllowed(applied) ?
        engine.apiKey || legacy?.apiKey || '' : '' };
    }
  } else throw new Error('Неизвестное действие');

  return { id, engine, engineProfiles: { ...saved, entries, credentials: secrets, active, legacy } };
}

function sameConfiguration(a, b) {
  if (!a || !b) return a === b;
  let first, second;
  try { first = validate(a); second = validate(b); }
  catch { return false; }
  delete first.name;
  delete second.name;
  first.env = Object.fromEntries(Object.entries(first.env).sort());
  second.env = Object.fromEntries(Object.entries(second.env).sort());
  return JSON.stringify(first) === JSON.stringify(second);
}

function sameLaunch(a, b) {
  if (!a || !b) return false;
  const launch = ['type', 'host', 'port', 'executable', 'cwd', 'model', 'distro', 'args', 'env', 'container', 'dockerContext'];
  const project = (profile) => Object.fromEntries(launch.map((field) => [field, profile[field]]));
  return sameConfiguration({ ...project(a), name: 'launch' }, { ...project(b), name: 'launch' });
}

module.exports = { change, sameConfiguration };
