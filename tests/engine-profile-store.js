'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { change } = require('../core/engine-profile-store');
const credentials = require('../core/engine-credentials');
const { validate, effective } = require('../core/engine-profiles');

const first = validate({ type: 'wsl', name: 'Qwen 27B', distro: 'Ubuntu-24.04', executable: '/opt/start.sh',
  args: ['--ctx-size', '131072'], env: { CUDA_VISIBLE_DEVICES: '0' }, keyRef: 'legacy' });
const legacy = { host: '127.0.0.1', port: 8003, apiKey: 'fixture-key', contextSize: 131072 };

test('save only updates a known ID, rename preserves settings, and reapply survives restart', () => {
  const cfg = { engine: legacy, historyPreferences: { keep: true } };
  assert.throws(() => change(cfg, { action: 'save', profile: first }), /отсутствует/);
  const created = change(cfg, { action: 'create', profile: first });
  assert.match(created.id, /^[a-f0-9-]{36}$/);
  const selected = change(created, { action: 'select', id: created.id });
  const renamed = change(selected, { action: 'save', id: created.id, profile: { ...first, name: 'Qwen renamed', modelId: 'live' } });
  assert.equal(renamed.id, created.id);
  assert.equal(renamed.engine.profile.name, first.name);
  assert.equal(renamed.engineProfiles.entries[created.id].modelId, 'live');
  const restarted = JSON.parse(JSON.stringify(renamed));
  const applied = change(restarted, { action: 'select', id: created.id }, { owned: true });
  assert.equal(applied.engine.profile.name, 'Qwen renamed');
  assert.equal(applied.engine.modelId, 'live');
  assert.equal(credentials.resolve(applied).apiKey, legacy.apiKey);
  assert.deepEqual(applied.engine.profile.args, first.args);
  assert.deepEqual(applied.engine.profile.env, first.env);
  assert.deepEqual(cfg.historyPreferences, { keep: true });
});

test('legacy duplicates are preserved, new duplicates are rejected, and deletion needs replacement', () => {
  const cfg = { engine: effective(first, legacy), engineProfiles: {
    active: 'old1', entries: { old1: first, old2: { ...first, port: 8004 } }, legacy,
  } };
  assert.throws(() => change(cfg, { action: 'create', profile: { ...first, name: ' qwen  27b ' } }), /уже существует/);
  assert.equal(change(cfg, { action: 'save', id: 'old2', profile: { ...first, port: 8005 } }).engineProfiles.entries.old1.port, 8003);
  assert.throws(() => change(cfg, { action: 'delete', id: 'old1' }), /другой профиль/);
  assert.throws(() => change(cfg, { action: 'delete', id: 'old1', replacement: 'old2' }, { owned: true }), /остановите/);
  const result = change(cfg, { action: 'delete', id: 'old1', replacement: 'old2' });
  assert.equal(result.engineProfiles.active, 'old2');
  assert.equal(result.engine.port, 8004);
  assert.deepEqual(Object.keys(result.engineProfiles.entries), ['old2']);
  assert.deepEqual(change(result, { action: 'select', id: '' }).engine, legacy);
});

test('duplicate copies protected credentials while import allocates a separate identity', () => {
  const cfg = { engine: legacy };
  const protectedEntry = change(cfg, { action: 'create', profile: { ...first, keyRef: 'profile' }, apiKey: 'synthetic' },
    { protect: () => 'protected-value' });
  const duplicated = change(protectedEntry, { action: 'duplicate', id: protectedEntry.id, name: 'Copy' });
  assert.equal(duplicated.engineProfiles.credentials[duplicated.id], 'protected-value');
  const imported = change(duplicated, { action: 'import', profile: { ...first, name: 'Imported', keyRef: 'profile', apiKey: 'ignored' } });
  assert.equal(imported.engineProfiles.entries[imported.id].keyRef, '');
  assert.equal(imported.engineProfiles.credentials[imported.id], undefined);
  assert.notEqual(imported.id, duplicated.id);
  const removed = change(imported, { action: 'delete', id: duplicated.id });
  assert.equal(removed.engineProfiles.credentials[protectedEntry.id], 'protected-value');
});

test('JSON errors report the precise line and column when V8 omits the offset', () => {
  const { describeJsonError } = require('../renderer/engine-profile-json');
  assert.deepEqual(describeJsonError('{\n  "name": }\n}', "Unexpected token '}'"), { line: 2, column: 11 });
  assert.deepEqual(describeJsonError('{\n  "flag": nope\n}', "Unexpected token 'o'"), { line: 2, column: 12 });
  assert.deepEqual(describeJsonError('{\n  "flag": [1,\n}', "Unexpected token '}'"), { line: 3, column: 1 });
});

test('moving an active profile to DPAPI leaves the original legacy key and does not persist the new key in plaintext', () => {
  const created = change({ engine: legacy }, { action: 'create', profile: first });
  const selected = change(created, { action: 'select', id: created.id });
  selected.engine.apiKey = 'rotated-key';
  const secured = change(selected, { action: 'credentials', id: created.id, keyRef: 'profile', apiKey: 'rotated-key' },
    { protect: () => 'protected-value' });
  assert.equal(secured.engineProfiles.legacy.apiKey, legacy.apiKey);
  assert.equal(secured.engine.apiKey, '');
  assert.equal(secured.engineProfiles.credentials[created.id], 'protected-value');
  assert.doesNotMatch(JSON.stringify(secured), /rotated-key/);
  const restored = change(secured, { action: 'credentials', id: created.id, keyRef: 'legacy' });
  assert.equal(credentials.resolve(restored).apiKey, legacy.apiKey);
});

test('applying saved DPAPI settings also leaves the original legacy slot intact', () => {
  const created = change({ engine: legacy }, { action: 'create', profile: first });
  const selected = change(created, { action: 'select', id: created.id });
  selected.engine.apiKey = 'rotated-key';
  const saved = change(selected, { action: 'save', id: created.id,
    profile: { ...first, keyRef: 'profile' }, apiKey: 'rotated-key' }, { protect: () => 'protected-value' });
  assert.equal(credentials.resolve(saved).apiKey, 'rotated-key');
  const applied = change(saved, { action: 'select', id: created.id }, { owned: true });
  assert.equal(applied.engineProfiles.legacy.apiKey, legacy.apiKey);
  assert.doesNotMatch(JSON.stringify(applied), /rotated-key/);
});
