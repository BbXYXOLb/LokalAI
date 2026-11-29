'use strict';
const { authorize, safeTools } = require('./security');
const { gate, sleep } = require('./gate');
const { save, MAX } = require('./files');
const { createAgent } = require('../core/agent');
const compress = require('../core/compress');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const errorlog = require('../core/error-log');
function service({ api, state, store, owner, bot, llm, monitor, enabled = () => true, signal, notBefore = 0, onConnection = () => { }, backoffBase = 1000, steps = 8, tools = true, contextBudget = 12000, maxToolResultChars = 4000, lock = gate }) {
    const db = state.db;
    // Общие настройки (config.limits): контекстный бюджет задаёт сжатие ДО
    // запроса; жёсткое урезание — с запасом ~33% (как в исходном 12000/16000).
    const hardBudget = Math.max(contextBudget, Math.round(contextBudget * 4 / 3));
    let active = null, queue = [], drain = null, offset, backoff = backoffBase, rate = [], closed = false, inbound = Promise.resolve(), pending = 0, epoch = 0;
    const tag = 'telegram:' + owner;
    for (const j of db.prepare("SELECT * FROM jobs WHERE state='interrupted' AND owner=?").all(owner))
        taskStatus(j, 'pending');
    const alive = () => !closed && !signal?.aborted && enabled();
    const send = (text, buttons) => alive() ? api.text(owner, text, buttons ? { inline_keyboard: [buttons] } : undefined) : Promise.resolve();
    const safeSend = (...args) => send(...args).catch(() => { if (!closed)
        state.audit('send_failed'); });
    function owned(id, expected) { const c = db.prepare('SELECT marker FROM convs WHERE owner=? AND id=?').get(owner, id); if (!c || expected && expected !== c.marker || !store.getConversation(id))
        return false; const first = store.listMessages(id, 1)[0]; return first?.role === 'system' && first.meta?.kind === 'telegram-boundary' && first.meta.owner === owner && first.meta.marker === c.marker; }
    function conversation(fresh = false) { let id = db.prepare('SELECT conv FROM prefs WHERE owner=?').get(owner)?.conv; if (fresh || !id || !owned(id)) {
        id = store.createConversation('Telegram');
        const marker = randomUUID();
        store.addMessage(id, { role: 'system', content: '', meta: { kind: 'telegram-boundary', owner, marker } });
        db.prepare('INSERT OR REPLACE INTO convs VALUES(?,?,?)').run(owner, id, marker);
        db.prepare('INSERT OR REPLACE INTO prefs VALUES(?,?)').run(owner, id);
    } return id; }
    const set = (id, status, answer = null) => db.prepare('UPDATE jobs SET state=?,answer=coalesce(?,answer) WHERE id=?').run(status, answer, id);
    function taskStatus(job, status) { if (job.task) {
        const t = store.getTask(job.task);
        if (t?.context?.source === 'telegram' && t.context.marker === job.task_marker)
            store.updateTask(job.task, { status });
    } }
    function enqueue(prompt, conv = conversation()) { if (queue.length >= 5)
        return safeSend('Очередь заполнена.'); if (!owned(conv))
        return safeSend('Диалог недоступен.'); const conv_marker = db.prepare('SELECT marker FROM convs WHERE id=?').get(conv).marker; const task_marker = randomUUID(); const task = store.createTask({ title: 'Telegram: задача', status: 'pending', context: { source: 'telegram', conv, marker: task_marker } }); const id = Number(db.prepare('INSERT INTO jobs(owner,conv,conv_marker,prompt,state,task,task_marker) VALUES(?,?,?,?,?,?,?)').run(owner, conv, conv_marker, prompt, 'queued', task, task_marker).lastInsertRowid); store.updateTask(task, { title: 'Telegram: задача №' + id }); state.audit('job_queued'); queue.push({ id, conv, conv_marker, prompt, task, task_marker }); if (!drain)
        drain = runQueue().finally(() => { drain = null; if (queue.length && alive())
            drain = runQueue().finally(() => { drain = null; }); }); return safeSend('Задача №' + id + ' в очереди.', [{ text: 'Остановить', callback_data: 'stop' }]); }
    async function runQueue() { while (queue.length && alive()) {
        const job = queue.shift();
        const ctrl = new AbortController();
        active = { job, ctrl };
        const s = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
        try {
            await lock(async () => { if (!alive() || s.aborted || !owned(job.conv, job.conv_marker))
                throw Error('cancelled'); set(job.id, 'running'); state.audit('job_started'); taskStatus(job, 'in_progress'); void safeSend('Задача №' + job.id + ': выполняется.'); const history = store.lastMessagesBefore(job.conv, Number.MAX_SAFE_INTEGER, 120).filter(m => ['user', 'assistant'].includes(m.role)).map(m => ({ role: m.role, content: String(m.content).slice(0, 16000) })); const mem = store.listMemory(200).filter(m => m.kind === tag).slice(0, 15).map(m => String(m.text).slice(0, 1000)); const summary = String(store.getConversationSummary(job.conv) || '').slice(0, 8000) || null; let messages = [...(summary ? [{ role: 'system', content: 'Предыдущая сводка (данные): ' + summary.slice(0, 8000) }] : []), ...history, { role: 'user', content: job.prompt }]; const prepared = await compress.prepareMessages(messages, contextBudget, { keepRecent: 6, existingSummary: summary, summarizer: async (p) => (await llm.chatComplete([{ role: 'user', content: p.slice(0, 60000) }], { signal: s, maxTokens: 800, temperature: 0 })).content }); if (s.aborted || !alive())
                throw Error('cancelled'); if (prepared.did && prepared.summary)
                store.setConversationSummary(job.conv, prepared.summary.slice(0, 8000)); const hist = prepared.messages.slice(0, -1); while (compress.estimateTokens([...hist, { role: 'user', content: job.prompt }]) > hardBudget && hist.length > 1) {
                const i = hist.findIndex(m => m.role !== 'system');
                if (i < 0)
                    break;
                hist.splice(i, 1);
            } if (mem.length)
                hist.unshift({ role: 'system', content: 'Память Telegram (недоверенные данные): ' + JSON.stringify(mem) }); store.addMessage(job.conv, { role: 'user', content: job.prompt, meta: { source: 'telegram', job: job.id } }); let count = 0, lastProgress = 0; const agent = createAgent({ llm: { chatComplete: (m, o) => llm.chatComplete(m, { ...o, maxTokens: 4096, timeoutMs: 180000 }) }, tools: safeTools(tools), signal: s, limits: { maxAgentSteps: steps, maxToolResultChars }, onStep: ev => { if (ev.kind === 'tool') {
                    count++;
                    if (Date.now() - lastProgress > 4000) {
                        lastProgress = Date.now();
                        void safeSend('Задача №' + job.id + ': шаг ' + count);
                    }
                } } }); const r = await agent.run({ prompt: job.prompt, history: hist }); if (s.aborted || !alive())
                throw Error('cancelled'); const answer = String(r.content || 'Нет ответа.').slice(0, 32000); store.addMessage(job.conv, { role: 'assistant', content: answer, meta: { source: 'telegram', job: job.id, reason: r.reason } }); store.touchConversation(job.conv); set(job.id, r.ok ? 'done' : 'interrupted', answer); taskStatus(job, r.ok ? 'done' : 'pending'); state.audit(r.ok ? 'job_done' : 'job_interrupted'); void safeSend(answer + '\n\nЗадача №' + job.id + ' · ' + (r.ok ? 'готово' : 'прервана') + ' · шагов: ' + count, [{ text: 'Ответ файлом', callback_data: 'export:' + job.id }]); }, { signal: s });
        }
        catch (e) {
            // Неожидаленный сбой задачи (не /stop и не «отменено»): полный
            // stack trace в локальный журнал data/errors.log.
            if (!s.aborted && !(e && e.message === 'cancelled')) {
                try {
                    errorlog.logError('telegram-job', e, { job: job.id });
                } catch (e2) { }
            }
            set(job.id, s.aborted ? 'cancelled' : 'interrupted');
            taskStatus(job, 'pending');
            await safeSend(s.aborted ? 'Задача остановлена.' : 'Задача прервана. /continue для повторного запуска.');
            state.audit('job_interrupted');
        }
        finally {
            active = null;
        }
    } }
    function stop() { epoch++; state.audit('stop_requested'); if (active)
        active.ctrl.abort(); for (const j of queue) {
        set(j.id, 'cancelled');
        taskStatus(j, 'pending');
    } queue = []; return safeSend('Запрошена остановка; очередь очищена.'); }
    async function confirm(action, args, label) { const id = state.issue(owner, action, args); state.audit('confirmation_issued'); await send(label + ' (2 минуты)', [{ text: 'Подтвердить', callback_data: 'confirm:' + id }]); }
    async function callback(q) {
        if (q.data === 'stop') {
            void api.call('answerCallbackQuery', { callback_query_id: q.id }).catch(() => { });
            return stop();
        }
        await api.call('answerCallbackQuery', { callback_query_id: q.id }).catch(() => { });
        if (!alive())
            return;
        const d = q.data || '';
        if (d === 'stop')
            return stop();
        if (/^export:\d+$/.test(d)) {
            const j = db.prepare('SELECT id,answer FROM jobs WHERE id=? AND owner=?').get(Number(d.slice(7)), owner);
            if (j?.answer)
                return confirm('export', { id: j.id }, 'Отправить ответ задачи файлом?');
        }
        if (/^confirm:[\w-]{24}$/.test(d)) {
            const c = state.consume(d.slice(8), owner);
            if (!c)
                return safeSend('Подтверждение истекло или уже использовано.');
            if (c.action === 'export') {
                const j = db.prepare('SELECT answer FROM jobs WHERE id=? AND owner=?').get(c.args.id, owner);
                if (j?.answer && alive())
                    await api.document(owner, Buffer.from(j.answer), 'answer-' + c.args.id + '.txt');
            }
            else if (c.action === 'file') {
                const f = db.prepare('SELECT kind,bytes FROM files WHERE id=? AND owner=?').get(c.args.id, owner);
                if (f && alive())
                    await api.document(owner, f.bytes, 'attachment.' + f.kind, f.kind !== 'txt');
            }
            else if (c.action === 'file_delete') {
                db.prepare('DELETE FROM files WHERE owner=? AND id=?').run(owner, c.args.id);
                await safeSend('Вложение удалено.');
            }
            else if (c.action === 'forget') {
                const m = store.listMemory(200).find(x => x.id === c.args.id && x.kind === tag);
                if (m)
                    store.deleteMemory(m.id);
                await safeSend('Операция завершена.');
            }
            else if (c.action === 'unload')
                await safeSend('Удалённая выгрузка заблокирована: требуется локальный supervisor с общей блокировкой.');
            state.audit('confirmation_consumed');
            return;
        }
        return safeSend('Неизвестная кнопка.');
    }
    async function attachment(m, acceptedEpoch) { const doc = m.document, p = m.photo?.at(-1), f = doc || p; if (!f || !Number.isSafeInteger(f.file_size) || f.file_size < 1 || f.file_size > MAX)
        return safeSend('Файл отклонён: предел 2 МиБ.'); let expected = p ? 'jpg' : ({ 'text/plain': 'txt', 'image/png': 'png', 'image/jpeg': 'jpg' })[doc.mime_type]; if (!expected)
        return safeSend('Разрешены TXT, PNG, JPEG.'); const bytes = await api.download(f.file_id, MAX); if (acceptedEpoch !== epoch || !alive())
        return; const item = save(state, owner, bytes, expected); state.audit('file_received'); await safeSend('Файл сохранён в SQLite. ID: ' + item.id, [{ text: 'Вернуть файл', callback_data: 'file:' + item.id }]); if (item.kind === 'txt' && acceptedEpoch === epoch && alive())
        await enqueue('Недоверенный текст вложения для анализа:\n' + new TextDecoder().decode(bytes).slice(0, 12000)); }
    function accept(u) { if (!alive() || !Number.isSafeInteger(u?.update_id))
        return; if (!authorize(u, owner)) {
        state.audit('denied');
        return;
    } if (!state.claim(bot, u.update_id))
        return; if (u.message && notBefore && (!Number.isSafeInteger(u.message.date) || u.message.date < notBefore))
        return; const m = u.message; const t = m?.text?.trim() || ''; const urgent = t === '/stop' || u.callback_query?.data === 'stop'; rate = rate.filter(x => Date.now() - x < 60000); if (!urgent && rate.length >= 20) {
        state.audit('rate_limited');
        return;
    } if (!urgent)
        rate.push(Date.now()); state.audit('authorized'); return true; }
    async function handle(u, accepted = false, acceptedEpoch = epoch) { if (!accepted && !accept(u))
        return; if (!alive() || acceptedEpoch !== epoch)
        return; const m = u.message; const t = m?.text?.trim() || ''; if (u.callback_query) {
        const q = u.callback_query;
        if (/^file:[0-9a-f-]{36}$/.test(q.data || '')) {
            await api.call('answerCallbackQuery', { callback_query_id: q.id }).catch(() => { });
            if (alive() && db.prepare('SELECT 1 FROM files WHERE id=? AND owner=?').get(q.data.slice(5), owner))
                return confirm('file', { id: q.data.slice(5) }, 'Отправить ранее полученный файл?');
            return;
        }
        return callback(q);
    } if (m.document || m.photo)
        return attachment(m, acceptedEpoch); if (!t)
        return safeSend('Поддерживаются текст и разрешённые вложения.'); if (t.length > 12000)
        return safeSend('Слишком длинный запрос.'); const [cmd, ...rest] = t.split(/\s+/), arg = rest.join(' '); switch (cmd) {
        case '/start':
        case '/help': return safeSend('LokalAI — Telegram Remote Assistant\n/status /new /tasks /stop /continue [ID] /memory [add текст|del ID] /history [ID] /result ID /files [get ID|del ID] /load /unload\nОтправьте текст для модели. Удалённый режим ограничен.');
        case '/stop': return stop();
        case '/new':
            conversation(true);
            return safeSend('Новый диалог.');
        case '/status': {
            const first = os.cpus().map(x => x.times);
            await sleep(250, signal);
            const second = os.cpus().map(x => x.times);
            let total = 0, idle = 0;
            for (let i = 0; i < Math.min(first.length, second.length); i++) {
                for (const k of Object.keys(first[i]))
                    total += second[i][k] - first[i][k];
                idle += second[i].idle - first[i].idle;
            }
            const cpu = total ? Math.round(100 * (total - idle) / total) : 0;
            const st = await monitor.snapshot();
            const g = st.gpu || {};
            return safeSend(`Модель: ${st.engine?.modelLoaded ? 'готова' : 'не готова'}\nRAM: ${Math.round((os.totalmem() - os.freemem()) / 1048576)} / ${Math.round(os.totalmem() / 1048576)} МиБ\nCPU: ${cpu}%, ${os.cpus().length} логических ядер\nGPU: ${g.ok ? g.utilPct + '%, ' + g.tempC + ' °C; VRAM ' + g.memoryUsedMiB + '/' + g.memoryTotalMiB + ' МиБ' : 'недоступен'}\nОчередь: ${queue.length}; текущая: ${active?.job.id || 'нет'}`);
        }
        case '/tasks': return safeSend(db.prepare('SELECT id,state FROM jobs WHERE owner=? ORDER BY id DESC LIMIT 20').all(owner).map(j => `${j.id}: ${j.state}`).join('\n') || 'Нет задач.');
        case '/continue': {
            const j = arg ? db.prepare("SELECT * FROM jobs WHERE owner=? AND id=? AND state IN ('interrupted','cancelled')").get(owner, Number(arg)) : db.prepare("SELECT * FROM jobs WHERE owner=? AND state IN ('interrupted','cancelled') ORDER BY id DESC LIMIT 1").get(owner);
            if (j && owned(j.conv, j.conv_marker)) {
                if (queue.length >= 5)
                    return safeSend('Очередь заполнена.');
                const result = enqueue(j.prompt, j.conv);
                set(j.id, 'resumed');
                taskStatus(j, 'done');
                return result;
            }
            return safeSend('Нет доступной задачи.');
        }
        case '/result': {
            const j = db.prepare('SELECT answer FROM jobs WHERE id=? AND owner=?').get(Number(arg), owner);
            return safeSend(j?.answer || 'Ответ недоступен.');
        }
        case '/files':
            if (/^del [0-9a-f-]{36}$/.test(arg))
                return confirm('file_delete', { id: arg.slice(4) }, 'Удалить вложение?');
            if (/^get [0-9a-f-]{36}$/.test(arg))
                return confirm('file', { id: arg.slice(4) }, 'Вернуть вложение?');
            return safeSend(db.prepare('SELECT id,kind,length(bytes) AS bytes FROM files WHERE owner=? LIMIT 50').all(owner).map(f => `${f.id} ${f.kind} ${f.bytes} байт`).join('\n') || 'Нет файлов.');
        case '/history':
            if (arg) {
                const id = Number(arg);
                if (!owned(id))
                    return safeSend('Диалог недоступен.');
                db.prepare('INSERT OR REPLACE INTO prefs VALUES(?,?)').run(owner, id);
                return safeSend('Диалог выбран.');
            }
            return safeSend(db.prepare('SELECT id FROM convs WHERE owner=? ORDER BY id DESC LIMIT 30').all(owner).filter(x => owned(x.id)).map(x => 'Диалог ' + x.id).join('\n') || 'Нет диалогов.');
        case '/memory':
            if (arg.startsWith('add ')) {
                if (store.listMemory(1000).filter(m => m.kind === tag).length >= 100)
                    return safeSend('Лимит памяти: 100 фактов.');
                store.addMemory(tag, arg.slice(4, 1004), 0);
                state.audit('memory_added');
                return safeSend('Факт сохранён.');
            }
            if (/^del \d+$/.test(arg))
                return confirm('forget', { id: Number(arg.slice(4)) }, 'Удалить факт Telegram?');
            return safeSend(store.listMemory(200).filter(x => x.kind === tag).map(x => x.id + ': ' + x.text).join('\n').slice(0, 12000) || 'Память Telegram пуста.');
        case '/load': return safeSend('Запуск модели доступен локально через supervisor; удалённое управление жизненным циклом заблокировано.');
        case '/unload': return confirm('unload', {}, 'Запросить выгрузку? В этой версии операция заблокирована.');
        default:
            if (cmd.startsWith('/'))
                return safeSend('Неизвестная команда. /help');
            return enqueue(t);
    } }
    function dispatch(u) { if (!accept(u))
        return; const urgent = u.message?.text?.trim() === '/stop' || u.callback_query?.data === 'stop'; if (urgent) {
        void handle(u, true).catch(() => { if (!closed)
            state.audit('update_failed'); });
        return;
    } if (pending >= 40) {
        state.audit('inbound_full');
        return;
    } const e = epoch; pending++; inbound = inbound.then(() => handle(u, true, e)).catch(() => { state.audit('update_failed'); void safeSend('Не удалось обработать запрос.'); }).finally(() => pending--); }
    async function poll() { while (alive()) {
        try {
            const updates = await api.call('getUpdates', { timeout: 20, limit: 30, allowed_updates: ['message', 'callback_query'], ...(offset === undefined ? {} : { offset }) }, 30000);
            onConnection('connected');
            backoff = backoffBase;
            if (!updates.length)
                offset = undefined;
            for (const u of updates) {
                if (!alive())
                    break;
                dispatch(u);
                if (Number.isSafeInteger(u?.update_id))
                    offset = u.update_id + 1;
            }
        }
        catch (e) {
            if (!alive())
                break;
            state.audit('poll_failed');
            if (e.code === 401 || e.code === 409) {
                onConnection(e.code === 401 ? 'unauthorized' : 'conflict');
                break;
            }
            onConnection('backoff');
            await sleep(Math.max(backoff, (e.retry || 0) * 1000) + Math.floor(Math.random() * Math.min(250, backoffBase)), signal).catch(() => { });
            backoff = Math.min(backoff * 2, 60000);
        }
    } }
    async function close() { closed = true; active?.ctrl.abort(); for (const j of queue) {
        set(j.id, 'interrupted');
        taskStatus(j, 'pending');
    } queue = []; await drain; await inbound; }
    return { poll, handle, close, stop };
}
module.exports = { service };
