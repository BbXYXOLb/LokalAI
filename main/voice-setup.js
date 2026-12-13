'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const archive = {
  url: 'https://github.com/ggml-org/whisper.cpp/releases/download/v1.8.6/whisper-bin-x64.zip',
  algorithm: 'sha256', digest: 'b07ea0b1b4115a38e1a7b07debf581f0b77d999925f8acb8f39d322b0ba0a822',
  limit: 8 * 1024 * 1024, origins: ['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'],
};
const model = {
  url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin',
  algorithm: 'sha1', digest: '465707469ff3a37a2b9b8d8f89f2f99de7299dac',
  limit: 160 * 1024 * 1024, origins: ['huggingface.co', 'cdn-lfs.hf.co', 'cdn-lfs-us-1.hf.co', 'cas-bridge.xethub.hf.co'],
};
const binaries = ['whisper-server.exe', 'whisper.dll', 'ggml.dll', 'ggml-base.dll', 'ggml-cpu.dll'];

async function downloadVoiceAsset(asset, file, request = fetch) {
  let target = new URL(asset.url);
  const signal = AbortSignal.timeout(240000);
  let response;
  for (let redirects = 0; redirects < 5; redirects++) {
    if (target.protocol !== 'https:' || target.username || target.password || target.port ||
        !asset.origins.includes(target.hostname)) throw new Error('Недоверенный источник Whisper');
    response = await request(target, { signal, redirect: 'manual' });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    await response.body?.cancel();
    target = new URL(response.headers.get('location'), target);
  }
  if (!response?.ok || !response.body) throw new Error('Официальный файл Whisper недоступен');
  const fd = await fs.open(file, 'wx', 0o600);
  const hash = createHash(asset.algorithm);
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > asset.limit) throw new Error('Файл Whisper превышает допустимый размер');
      hash.update(chunk);
      for (let offset = 0; offset < chunk.length;) {
        const { bytesWritten } = await fd.write(chunk, offset, chunk.length - offset);
        if (!bytesWritten) throw new Error('Не удалось записать файл Whisper');
        offset += bytesWritten;
      }
    }
    if (hash.digest('hex') !== asset.digest) throw new Error('Контрольная сумма Whisper не совпала');
  } finally { await fd.close(); }
}

async function unpack(zip, output) {
  const script = [
    '$ErrorActionPreference="Stop"',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    '$zip=[IO.Compression.ZipFile]::OpenRead($env:LOKALAI_VOICE_ZIP)',
    'try {',
    ...binaries.map((name) =>
      `$entry=$zip.GetEntry("Release/${name}"); if (!$entry -or $entry.Length -le 0 -or $entry.Length -gt 16777216) { throw "Whisper bundle incomplete" }; [IO.Compression.ZipFileExtensions]::ExtractToFile($entry,(Join-Path $env:LOKALAI_VOICE_OUT "${name}"),$false)`),
    '} finally { $zip.Dispose() }',
  ].join('\n');
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await promisify(execFile)(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    env: { ...process.env, LOKALAI_VOICE_ZIP: zip, LOKALAI_VOICE_OUT: output }, windowsHide: true, timeout: 30000,
  });
}

async function installVoice(root, save) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Автоустановка Whisper доступна для Windows x64');
  await fs.mkdir(root, { recursive: true });
  const dir = path.join(root, 'whisper-' + randomUUID());
  await fs.mkdir(dir);
  const zip = path.join(dir, 'bundle.zip');
  const weights = path.join(dir, 'ggml-base.bin');
  try {
    await downloadVoiceAsset(archive, zip);
    await unpack(zip, dir);
    await fs.rm(zip);
    await downloadVoiceAsset(model, weights);
    const engine = { bin: path.join(dir, binaries[0]), weights, runtime: 'msvc-x64' };
    save(engine);
    return engine;
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

module.exports = { installVoice, downloadVoiceAsset };
