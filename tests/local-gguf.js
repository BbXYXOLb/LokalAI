'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const local = require('../core/local-gguf');

test('local GGUF checks the file and keeps model paths in a single non-shell argument', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lokalai-local-gguf-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'llama-server.exe');
  const model = path.join(dir, 'Модель с пробелами.gguf');
  fs.writeFileSync(bin, '');
  fs.writeFileSync(model, Buffer.from([71, 71, 85, 70, 3, 0, 0, 0]));
  const args = local.argv(local.select(bin, model));
  assert.deepEqual(args.slice(0, 3), [bin, '--model', model]);
  assert.ok(args.includes('--jinja'));
  assert.ok(args.includes('127.0.0.1'));
  fs.writeFileSync(model, 'corrupted');
  assert.throws(() => local.select(bin, model), /GGUF/);
});
