'use strict';
const s = require('./settings');
const { randomUUID } = require('node:crypto');
const { createApi } = require('./api');
function register(ipcMain) { ipcMain.handle('telegram:autostart', (_e, action) => { try {
    return { ok: true, status: s.autostart(action) };
}
catch {
    return { ok: false, error: 'Планировщик недоступен. Проверьте инструкцию установки.' };
} }); ipcMain.handle('telegram:settings', () => ({ config: s.read(), configured: s.configured(), status: s.status(), audit: s.audit() })); ipcMain.handle('telegram:save', async (e, p) => { try {
    if (!p || typeof p.owner !== 'string' || (p.owner !== '' || p.enabled === true) && (!/^[1-9]\d{0,15}$/.test(p.owner) || !Number.isSafeInteger(Number(p.owner))) || !Number.isInteger(p.steps) || p.steps < 1 || p.steps > 12)
        throw Error('Проверьте ID и лимит шагов');
    s.disable();
    if (p.token)
        s.setToken(p.token);
    if (p.enabled && !s.configured())
        throw Error('Сначала задайте токен');
    const c = s.save({ enabled: p.enabled === true, owner: p.owner, steps: p.steps, tools: p.tools === true, revision: randomUUID(), notBefore: Math.floor(Date.now() / 1000) });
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
