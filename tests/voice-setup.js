'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { downloadVoiceAsset } = require('../main/voice-setup');

test('Whisper downloads verify redirects, size and digest', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lokalai-whisper-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bytes = Buffer.from('voice fixture');
  const asset = { url: 'https://example.test/voice', origins: ['example.test'], algorithm: 'sha256',
    digest: createHash('sha256').update(bytes).digest('hex'), limit: 32 };
  await downloadVoiceAsset(asset, path.join(dir, 'verified'), async () => new Response(bytes));
  assert.deepEqual(await fs.readFile(path.join(dir, 'verified')), bytes);
  await assert.rejects(downloadVoiceAsset(asset, path.join(dir, 'redirected'),
    async () => Response.redirect('https://other.test/voice')), /Недоверенный/);
  await assert.rejects(downloadVoiceAsset(asset, path.join(dir, 'damaged'), async () => new Response('damaged')), /сумма/);
  await assert.rejects(downloadVoiceAsset(asset, path.join(dir, 'oversized'), async () => new Response(Buffer.alloc(64))), /размер/);
});
