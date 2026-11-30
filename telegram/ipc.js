'use strict';
const s = require('./settings');
const { randomUUID } = require('node:crypto');
const { createApi } = require('./api');
const { policy, limits } = require('./performance');
const core = require('../core/config');
function register(ipcMain) { ipcMain.handle('telegram:autostart', (_e, action) => { try {
    return { ok: true, status: s.autostart(action) };
}
catch {
    return { ok: false, error: 'Планировщик недоступен. Проверьте инструкцию установки.' };
} }); ipcMain.handle('telegram:settings', () => ({ config: s.read(), effective: limits(s.read(),core.loadConfig()), shared: core.loadConfig().limits, configured: s.configured(), status: s.status(), audit: s.audit() })); ipcMain.handle('telegram:save', async (e, p) => { try {
    if (!p || typeof p.owner !== 'string' || (p.owner !== '' || p.enabled === true) && (!/^[1-9]\d{0,15}$/.test(p.owner) || !Number.isSafeInteger(Number(p.owner))) || !Number.isInteger(p.steps) || p.steps < 0 || p.steps > 200 || ![0,65536,81920,98304].includes(p.contextBudget) || !p.permissions || typeof p.permissions !== 'object' || Object.keys(p.permissions).some(k=>!['stats','web','reader','files'].includes(k)) || ['stats','web','reader','files'].some(k=>typeof p.permissions[k]!=='boolean') || typeof p.sharedHistory!=='boolean' || typeof p.sharedMemory!=='boolean')
        throw Error('Проверьте ID и лимит шагов');
    s.disable();
    if (p.token)
        s.setToken(p.token);
    if (p.enabled && !s.configured())
        throw Error('Сначала задайте токен');
    const c = s.save({ enabled: p.enabled === true, owner: p.owner, ...policy(p), tools: p.permissions.stats, revision: randomUUID(), notBefore: Math.floor(Date.now() / 1000) });
    if (c.enabled)
        s.launch();
    return { ok: true };
}
catch {
    return { ok: false, error: 'Не удалось сохранить или запустить. Проверьте ID, токен и portable Node.js.' };
} }); ipcMain.handle('telegram:disable', () => { try {
    s.disable();
    return { ok: true };
}
catch {
    return { ok: false, error: 'Ошибка записи настроек' };
} }); ipcMain.handle('telegram:check', async () => { try {
    const me = await createApi(s.getToken()).call('getMe');
    return { ok: true, bot: String(me.username || '') };
}
catch {
    return { ok: false, error: 'Не удалось проверить подключение' };
} }); }
module.exports = { register };
