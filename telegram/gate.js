'use strict';
// SQLite lock in a separate database; OS releases it on process death.
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs'), path = require('node:path');
const root = path.resolve(__dirname, '../data');
const sleep = (ms, signal) => new Promise((resolve, reject) => { if (signal?.aborted)
    return reject(new Error('aborted')); const done = () => { clearTimeout(t); signal?.removeEventListener('abort', abort); resolve(); }; const abort = () => { clearTimeout(t); signal?.removeEventListener('abort', abort); reject(new Error('aborted')); }; const t = setTimeout(done, ms); signal?.addEventListener('abort', abort, { once: true }); });
async function gate(fn, { signal, file = path.join(root, 'telegram-turn-lock.sqlite'), wait = Infinity } = {}) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    let locked = false;
    const end = Date.now() + wait;
    try {
        db.exec('PRAGMA busy_timeout=0');
        while (!locked) {
            if (signal?.aborted)
                throw Error('aborted');
            try {
                db.exec('BEGIN EXCLUSIVE');
                locked = true;
            }
            catch (e) {
                if (!/locked|busy/i.test(e.message) || Date.now() >= end)
                    throw e;
                await sleep(200, signal);
            }
        }
        if (signal?.aborted)
            throw Error('aborted');
        return await fn();
    }
    finally {
        if (locked)
            db.exec('ROLLBACK');
        db.close();
    }
}
module.exports = { gate, sleep };
