'use strict';
const { sleep } = require('./gate');
class ApiError extends Error {
    constructor(code, retry = 0) { super('Telegram API ' + code); this.code = code; this.retry = retry; }
}
function chunks(text, max = 3500) { const out = []; let part = ''; for (const ch of String(text)) {
    if (part.length + ch.length > max) {
        out.push(part);
        part = '';
    }
    part += ch;
} if (part)
    out.push(part); return out; }
async function bounded(response, max) { if (!response.ok)
    throw new ApiError(response.status); const reader = response.body.getReader(); let size = 0; const parts = []; try {
    while (true) {
        const { done, value } = await reader.read();
        if (done)
            break;
        size += value.length;
        if (size > max)
            throw Error('limit');
        parts.push(Buffer.from(value));
    }
    return Buffer.concat(parts);
}
finally {
    await reader.cancel().catch(() => { });
} }
// Telegram entities use UTF-16 offsets; unmatched markup stays literal.
function markdown(raw) { let text = '', last = 0; const entities = []; const re = /\*\*([^*\n]+)\*\*|`([^`\n]+)`/g; for (const m of raw.matchAll(re)) {
    text += raw.slice(last, m.index);
    const value = m[1] || m[2];
    entities.push({ type: m[1] ? 'bold' : 'code', offset: text.length, length: value.length });
    text += value;
    last = m.index + m[0].length;
} text += raw.slice(last); return { text, entities }; }
function createApi(token, { base = 'https://api.telegram.org', fetcher = fetch, signal, sendInterval = 1100 } = {}) {
    if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token))
        throw Error('Некорректный токен');
    let tail = Promise.resolve(), next = 0, pending = 0;
    const request = async (url, options, timeout, max) => { try {
        return await bounded(await fetcher(url, { ...options, redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout) }), max);
    }
    catch (e) {
        if (e instanceof ApiError)
            throw e;
        throw new ApiError(0);
    } };
    async function call(method, data = {}, timeout = 15000) { let raw; try {
        const r = await fetcher(`${base}/bot${token}/${method}`, { method: 'POST', headers: data instanceof FormData ? {} : { 'Content-Type': 'application/json' }, body: data instanceof FormData ? data : JSON.stringify(data), redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout) });
        raw = JSON.parse((await bounded({ ok: true, body: r.body }, 4 * 1024 * 1024)).toString());
        if (!r.ok || !raw.ok)
            throw new ApiError(Number(raw.error_code) || r.status, Math.min(3600, Math.max(0, Number(raw.parameters?.retry_after) || 0)));
        return raw.result;
    }
    catch (e) {
        if (e instanceof ApiError)
            throw e;
        throw new ApiError(0);
    } }
    function send(method, data, timeout) { if (pending >= 24)
        return Promise.reject(new ApiError(429)); pending++; const job = tail.then(async () => { for (let n = 0; n < 3; n++) {
        await sleep(Math.max(0, next - Date.now()), signal);
        next = Date.now() + sendInterval;
        try {
            return await call(method, data, timeout);
        }
        catch (e) {
            if (e.code !== 429 || n === 2)
                throw e;
            next = Math.max(next, Date.now() + 1000 * (e.retry || 2));
        }
    } }); tail = job.catch(() => { }); return job.finally(() => pending--); }
    return { call, async text(chat, text, markup, plain = false) { let last; const parts=chunks(text || 'Нет текста.'); for (let i=0;i<parts.length;i++) { const part=parts[i];
            last = await send('sendMessage', { chat_id: chat, ...(plain ? { text: part } : markdown(part)), link_preview_options: { is_disabled: true }, protect_content: true, ...(markup && i===parts.length-1 ? { reply_markup: markup } : {}) }); } return last; }, editText(chat, id, text) { return send('editMessageText', {chat_id:chat,message_id:id,text:String(text).slice(0,3500),link_preview_options:{is_disabled:true}}); }, async document(chat, bytes, name, photo = false) { const f = new FormData(); f.set('chat_id', String(chat)); f.set('protect_content', 'true'); f.set(photo ? 'photo' : 'document', new Blob([bytes]), name); return send(photo ? 'sendPhoto' : 'sendDocument', f, 90000); }, async download(id, max) { const f = await call('getFile', { file_id: id }); if (f.file_size > max || typeof f.file_path !== 'string' || !f.file_path.split('/').every(p => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(p)))
            throw Error('invalid file'); return request(`${base}/file/bot${token}/${f.file_path}`, {}, 90000, max); } };
}
module.exports = { createApi, ApiError, chunks, bounded, markdown };
