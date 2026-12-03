'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { migrate, windowSettings, catalog } = require('../core/settings-center');

test('migration handles a BOM, preserves prior data and creates a single backup', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lokalai-настройки-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const file = path.join(root, 'настройки.json');
  const original = { app: { lang: 'ru' }, engine: { apiKey: 'fixture', path: 'D:\\Модели' }, unknown: { anything: true } };
  fs.writeFileSync(file, '\uFEFF' + JSON.stringify(original));
  assert.equal(migrate(file), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { ...original, settingsSchemaVersion: 1 });
  assert.equal(migrate(file), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file + '.before-settings-v1', 'utf8').slice(1)), original);
  assert.throws(() => windowSettings({ theme: 'invalid' }));
});

test('settings search handles Russian case and multiple terms', () => {
  const sandbox = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../renderer/settings-center.js'), 'utf8'), sandbox);
  const { matches } = sandbox.window.SettingsCenter;
  assert.equal(matches('Отчёт CPU и бюджет ТОКЕНОВ', 'отчет токенов'), true);
  assert.equal(matches('Отчёт CPU и бюджет ТОКЕНОВ', 'gpu токенов'), false);
});

test('catalog lists canonical generation fields without exposing effective secrets', () => {
  const values = catalog();
  assert.ok(values.some((entry) => entry.key === 'generation.topK' && entry.default === 40));
  assert.ok(values.some((entry) => entry.key === 'intent.mode' && entry.scopes.includes('project')));
  assert.ok(values.some((entry) => entry.key === 'voice.microphone' && entry.sensitive));
  assert.ok(values.every((entry) => !entry.key.toLowerCase().includes('apikey')));
});
