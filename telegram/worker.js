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
async function run(initial, stage) {
    if (process.platform !== 'win32')
        throw Error('Production worker: Windows only');
    stage('privileges');
    cfg.assertStandard();
    stage('engine');
    if (core.getConfig().engine.host !== '127.0.0.1')
        throw Error('Loopback only');
    fs.mkdirSync(cfg.dir, { recursive: true });
    stage('lock');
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
        let botName = '', connection = 'connecting', reason;
        const mark = () => { if (enabled()) cfg.writeStatus(connection, c.revision, reason, botName); };
        const stop = () => ctrl.abort();
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
        try {
            mark();
            let api;
            try { api = createApi(cfg.getToken(), { signal: ctrl.signal }); }
            catch {
                connection = 'error';
                reason = 'token';
                return;
            }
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
                    reason = 'database';
                    state = open(path.join(cfg.dir, 'state.sqlite'));
                    store = require('../core/db').createStore(core.resolvePath(core.getConfig().paths.sqlite));
                    // Each turn reads the latest shared limits from disk; endpoint and DB remain fixed for this worker.
                    // A change of owner/token/permissions is a revision change and aborts the old worker.
                    svc = service({ api, state, store, owner:c.owner, bot:String(me.id), llm:require('../core/llm'), monitor:require('../core/monitor'),
                        permissions:c.permissions, sharedHistory:c.sharedHistory, sharedMemory:c.sharedMemory,
                        getLimits:()=>limits(c,core.loadConfig()), notBefore:c.notBefore, signal:ctrl.signal, enabled,
                        onConnection:s=>{connection=s;} });
                    reason = undefined;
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
async function main() {
    const initial = cfg.read();
    if (!initial.enabled || !initial.owner) return;
    let reason;
    try {
        await run(initial, (stage) => { reason = stage; });
    } catch (error) {
        const current = cfg.read();
        if (current.enabled && current.revision === initial.revision) {
            try { cfg.writeStatus('error', initial.revision, reason); } catch { /* status file unavailable */ }
        }
        throw error;
    }
}
if (require.main === module)
    main().catch(() => { process.exitCode = 1; });
module.exports = { main };
