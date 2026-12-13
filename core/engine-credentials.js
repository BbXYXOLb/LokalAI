'use strict';

const local = (host) => ['127.0.0.1', 'localhost'].includes(host);
const legacyAllowed = (profile) => local(profile.host || '127.0.0.1') &&
  (profile.keyRef === 'legacy' || (profile.type === 'wsl' && !profile.keyRef));

function dpapi(operation, input) {
  if (process.platform !== 'win32') throw new Error('Шифрование ключей профилей доступно в Windows');
  try {
    const { Dpapi } = require('@primno/dpapi');
    return operation === 'protect'
      ? Buffer.from(Dpapi.protectData(Buffer.from(input, 'utf8'), null, 'CurrentUser')).toString('base64')
      : Buffer.from(Dpapi.unprotectData(Buffer.from(input, 'base64'), null, 'CurrentUser')).toString('utf8');
  } catch {
    throw new Error('Windows DPAPI не смог обработать ключ профиля');
  }
}

function protect(key) {
  if (typeof key !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(key)) throw new Error('Проверьте API-ключ: допустима одна строка без пробелов');
  return dpapi('protect', key);
}

let cached;
function resolve(config) {
  const engine = config.engine;
  const profiles = config.engineProfiles;
  const profile = engine.profile || profiles?.entries?.[profiles.active];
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
