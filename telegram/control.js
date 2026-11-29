'use strict';
// Local commands. Never accept a bot token as a command-line argument.
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const s = require('./settings');
const { gate } = require('./gate');
const { createApi } = require('./api');
async function identify() {
    if (s.read().enabled)
        throw Error('Сначала отключите интеграцию в GUI.');
    if (!s.configured())
        throw Error('Сначала сохраните токен в GUI, оставив интеграцию выключенной.');
    s.assertStandard();
    await gate(async () => {
        if (s.read().enabled)
            throw Error('Интеграция включена.');
        const deadline = AbortSignal.timeout(120000);
        const api = createApi(s.getToken(), { signal: deadline });
        const bot = await api.call('getMe');
        if ((await api.call('getWebhookInfo'))?.url)
            throw Error('Для этого бота настроен webhook.');
        const challenge = '/id ' + randomBytes(12).toString('hex');
        console.log('Откройте личный чат с @' + bot.username + ' и отправьте ровно эту строку:');
        console.log(challenge);
        console.log('ID будет показан только здесь. Настройки автоматически не изменяются.');
        let offset;
        while (!deadline.aborted && !s.read().enabled) {
            const updates = await api.call('getUpdates', { timeout: 10, limit: 50, allowed_updates: ['message'], ...(offset === undefined ? {} : { offset }) }, 15000);
            for (const u of updates) {
                offset = u.update_id + 1;
                const m = u.message;
                if (m?.chat?.type === 'private' && m.text === challenge && !m.from?.is_bot && Number.isSafeInteger(m.from?.id) && m.from.id === m.chat.id) {
                    // Acknowledge challenge only; no admin registration or remote action.
                    console.log('Ваш Telegram User ID: ' + m.from.id);
                    try {
                        await api.call('getUpdates', { offset, timeout: 0, limit: 1, allowed_updates: ['message'] }, 5000);
                    }
                    catch { }
                    return;
                }
            }
        }
        throw Error('Время ожидания истекло или интеграция включена.');
    }, { file: path.join(s.dir, 'worker-lock.sqlite'), wait: 15000 });
}
async function main() {
    switch (process.argv[2]) {
        case 'disable':
            s.disable();
            console.log('Удалённый доступ отключён.');
            break;
        case 'start':
            if (!s.read().enabled)
                throw Error('Включите интеграцию в GUI');
            s.launch();
            console.log('Запуск запрошен.');
            break;
        case 'status':
            console.log(JSON.stringify({ enabled: s.read().enabled, configured: s.configured(), status: s.status() }, null, 2));
            break;
        case 'identify':
            await identify();
            break;
        default: throw Error('Команды: disable | start | status | identify');
    }
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });
