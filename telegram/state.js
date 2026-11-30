'use strict';
const { DatabaseSync } = require('node:sqlite');
const { randomBytes } = require('node:crypto');
function open(file) {
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS seen(bot TEXT,id INTEGER,at INTEGER,PRIMARY KEY(bot,id)); CREATE TABLE IF NOT EXISTS jobs(id INTEGER PRIMARY KEY, owner TEXT,conv INTEGER,conv_marker TEXT,prompt TEXT,state TEXT,answer TEXT,task INTEGER,task_marker TEXT); CREATE TABLE IF NOT EXISTS convs(owner TEXT,id INTEGER PRIMARY KEY,marker TEXT NOT NULL); CREATE TABLE IF NOT EXISTS prefs(owner TEXT PRIMARY KEY,conv INTEGER); CREATE TABLE IF NOT EXISTS confirms(id TEXT PRIMARY KEY,owner TEXT,action TEXT,args TEXT,expires INTEGER); CREATE TABLE IF NOT EXISTS checkpoints(job INTEGER PRIMARY KEY,root INTEGER NOT NULL,history TEXT); CREATE TABLE IF NOT EXISTS artifacts(id TEXT PRIMARY KEY,name TEXT NOT NULL,digest TEXT NOT NULL); CREATE TABLE IF NOT EXISTS audit(at INTEGER,event TEXT); CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY,owner TEXT,kind TEXT,bytes BLOB); DELETE FROM confirms; DELETE FROM seen WHERE at < (unixepoch()*1000-172800000); UPDATE jobs SET state='interrupted' WHERE state IN ('queued','running');`);
    let lastPrune = Date.now();
    const tx = fn => { db.exec('BEGIN IMMEDIATE'); try {
        const r = fn();
        db.exec('COMMIT');
        return r;
    }
    catch (e) {
        db.exec('ROLLBACK');
        throw e;
    } };
    return { db, claim(bot, id) { if (Date.now() - lastPrune > 3600000) {
            db.prepare('DELETE FROM seen WHERE at<?').run(Date.now() - 172800000);
            lastPrune = Date.now();
        } return !!db.prepare('INSERT OR IGNORE INTO seen VALUES(?,?,?)').run(bot, id, Date.now()).changes; }, audit(event) { db.prepare('INSERT INTO audit VALUES(?,?)').run(Date.now(), event); db.exec('DELETE FROM audit WHERE rowid NOT IN (SELECT rowid FROM audit ORDER BY rowid DESC LIMIT 2000)'); }, issue(owner, action, args, ttl = 120000) { const id = randomBytes(18).toString('base64url'); db.prepare('DELETE FROM confirms WHERE expires<=?').run(Date.now()); db.prepare('INSERT INTO confirms VALUES(?,?,?,?,?)').run(id, owner, action, JSON.stringify(args), Date.now() + ttl); return id; }, consume(id, owner) { return tx(() => { const r = db.prepare('SELECT * FROM confirms WHERE id=? AND owner=? AND expires>?').get(id, owner, Date.now()); if (!r)
            return null; db.prepare('DELETE FROM confirms WHERE id=?').run(id); return { action: r.action, args: JSON.parse(r.args) }; }); }, close() { db.close(); } };
}
module.exports = { open };
