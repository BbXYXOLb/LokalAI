'use strict';
const { createRegistry } = require('../core/tools/registry');
function authorize(update, owner) { const m = update.callback_query?.message || update.message; const from = update.callback_query?.from || update.message?.from; if (!m || !from || from.is_bot || m.chat?.type !== 'private' || m.sender_chat || !Number.isSafeInteger(from.id) || !Number.isSafeInteger(m.chat.id) || String(from.id) !== owner || String(m.chat.id) !== owner)
    return false; return true; }
function safeTools(enabled = true) { const r = createRegistry(); if (enabled)
    r.register({ name: 'text_stats', description: 'Количество символов, слов и строк предоставленного текста. Не читает файлы.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, run({ text }) { if (typeof text !== 'string' || text.length > 16000)
            throw Error('limit'); return { characters: [...text].length, words: text.trim() ? text.trim().split(/\s+/u).length : 0, lines: text.split('\n').length }; } }); return r; }
module.exports = { authorize, safeTools };
