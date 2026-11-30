'use strict';
// Production entry point. No Electron, no model startup, no listening socket.
const fs = require('node:fs');
const path = require('node:path');
const cfg = require('./settings');
const { gate, sleep } = require('./gate');
const { createApi } = require('./api');
const { open } = require('./state');
const { service } = require('./service');
const core = require('../core/config');
const { limits } = require('./performance');
async function main() {
    if (process.platform !== 'win32')
        throw Error('Production worker: Windows only');
    const initial = cfg.read();
    if (!initial.enabled || !initial.owner)
        return;
    cfg.assertStandard();
    if (core.getConfig().engine.host !== '127.0.0.1')
        throw Error('Loopback only');
    fs.mkdirSync(cfg.dir, { recursive: true });
    await gate(async () => {
        const c = cfg.read();
        if (!c.enabled || c.revision !== initial.revision)
            return;
        const ctrl = new AbortController();
        const enabled = () => {
            const n = cfg.read();
            return n.enabled && n.revision === c.revision && n.owner === c.owner;
        };
        let timer, state, store, svc;
        let botName = '', connection = 'connecting';
        const mark = () => cfg.atomic(path.join(cfg.dir, 'status.json'), JSON.stringify({ state: connection, bot: botName, at: Date.now() }));
        const stop = () => ctrl.abort();
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
        try {
            mark();
            const api = createApi(cfg.getToken(), { signal: ctrl.signal });
            timer = setInterval(() => {
                if (!enabled())
                    ctrl.abort();
                else
                    try {
                        mark();
                    }
                    catch {
                        ctrl.abort();
                    }
            }, 1000);
            let delay = 1000;
            while (!ctrl.signal.aborted) {
                try {
                    const me = await api.call('getMe');
                    if (!me?.id)
                        throw Error('bot');
                    botName = String(me.username || '');
                    const hook = await api.call('getWebhookInfo');
                    if (hook?.url) {
                        connection = 'webhook_conflict';
                        return;
                    }
                    state = open(path.join(cfg.dir, 'state.sqlite'));
                    store = require('../core/db').createStore(core.resolvePath(core.getConfig().paths.sqlite));
                    // Each turn reads the latest shared limits from disk; endpoint and DB remain fixed for this worker.
                    // A change of owner/token/permissions is a revision change and aborts the old worker.
                    svc = service({ api, state, store, owner:c.owner, bot:String(me.id), llm:require('../core/llm'), monitor:require('../core/monitor'),
                        permissions:c.permissions, sharedHistory:c.sharedHistory, sharedMemory:c.sharedMemory,
                        getLimits:()=>limits(c,core.loadConfig()), notBefore:c.notBefore, signal:ctrl.signal, enabled,
                        onConnection:s=>{connection=s;} });
                    connection = 'polling';
                    await svc.poll();
                    return;
                }
                catch (e) {
                    if (ctrl.signal.aborted)
                        return;
                    if (state || store || e.code === 401 || e.code === 409 || !e.code && e.code !== 0) {
                        connection = e.code === 401 ? 'unauthorized' : e.code === 409 ? 'conflict' : 'error';
                        return;
                    }
                    connection = 'backoff';
                    await sleep(Math.max(delay, (e.retry || 0) * 1000), ctrl.signal).catch(() => { });
                    delay = Math.min(delay * 2, 60000);
                }
            }
        }
        finally {
            ctrl.abort();
            clearInterval(timer);
            try {
                await svc?.close();
            }
            finally {
                store?.close();
                state?.close();
                if (!['unauthorized', 'conflict', 'webhook_conflict', 'error'].includes(connection) || !enabled())
                    connection = 'offline';
                mark();
                process.off('SIGINT', stop);
                process.off('SIGTERM', stop);
            }
        }
    }, { file: path.join(cfg.dir, 'worker-lock.sqlite'), wait: 15000 });
}
if (require.main === module)
    main().catch(() => { process.exitCode = 1; });
module.exports = { main };
