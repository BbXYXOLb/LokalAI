'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');

const local = (host) => ['127.0.0.1', 'localhost'].includes(host);
const legacyAllowed = (profile) => local(profile.host || '127.0.0.1') &&
  (profile.keyRef === 'legacy' || (profile.type === 'wsl' && !profile.keyRef));

function dpapi(operation, input) {
  if (process.platform !== 'win32') throw new Error('Шифрование ключей профилей доступно в Windows');
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const protect = 'ConvertFrom-SecureString (ConvertTo-SecureString $s -AsPlainText -Force)';
  const unprotect = '$p=[Runtime.InteropServices.Marshal]::SecureStringToBSTR((ConvertTo-SecureString $s)); try {[Runtime.InteropServices.Marshal]::PtrToStringBSTR($p)} finally {[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p)}';
  const result = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-Command',
    '$ErrorActionPreference="Stop"; $s=[Console]::In.ReadToEnd(); ' + (operation === 'protect' ? protect : unprotect)],
  { input, encoding: 'utf8', windowsHide: true, timeout: 8000, maxBuffer: 65536 });
  if (result.status !== 0 || !result.stdout?.trim()) throw new Error('Windows DPAPI не смог обработать ключ профиля');
  return result.stdout.trim();
}

function protect(key) {
  if (typeof key !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(key)) throw new Error('Проверьте API-ключ: допустима одна строка без пробелов');
  if (process.platform !== 'win32') throw new Error('Шифрование ключей профилей доступно в Windows');
  return dpapi('protect', key);
}

let cached;
function resolve(config) {
  const engine = config.engine;
  const profiles = config.engineProfiles;
  const profile = profiles?.entries?.[profiles.active] || engine.profile;
  if (!profile) return engine;
  if (profile.keyRef === 'profile') {
    if (!local(engine.host)) return { ...engine, apiKey: '', authError: 'Защищённый ключ доступен только на localhost.' };
    const encrypted = profiles?.credentials?.[profiles.active];
    if (cached?.encrypted !== encrypted || !cached) {
      try { cached = { encrypted, apiKey: dpapi('unprotect', encrypted || '') }; }
      catch { cached = { encrypted, authError: 'Не удалось прочитать защищённый API-ключ. Сохраните ключ профиля заново.' }; }
    }
    return { ...engine, apiKey: cached.apiKey || '', authError: cached.authError };
  }
  return { ...engine, apiKey: legacyAllowed(profile) && local(engine.host)
    ? engine.apiKey || profiles?.legacy?.apiKey || '' : '' };
}

module.exports = { protect, resolve, legacyAllowed };
