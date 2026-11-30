'use strict';
const fs = require('node:fs'), path = require('node:path'), { spawn, spawnSync } = require('node:child_process'), { randomUUID } = require('node:crypto');
const dir = path.join(require('../core/config').ROOT, 'data', 'telegram');
const { policy } = require('./performance');
const secretDir = () => { if (process.platform !== 'win32' || !process.env.LOCALAPPDATA)
    throw Error('Требуется Windows и LOCALAPPDATA'); return path.join(process.env.LOCALAPPDATA, 'LokalAI-Telegram'); };
function read() { try {
    const c = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
    const p = policy({...c, steps: c.permissions === undefined && c.steps === 8 ? 30 : c.steps});
    return { enabled: c.enabled === true, owner: typeof c.owner === 'string' && /^[1-9]\d{0,15}$/.test(c.owner) && Number.isSafeInteger(Number(c.owner)) ? c.owner : '', ...p, tools:p.permissions.stats, revision:String(c.revision||''), notBefore:Number(c.notBefore)||0 };
} catch { const p=policy({tools:true}); return {enabled:false,owner:'',...p,tools:true,revision:'',notBefore:0}; } }
function atomic(file, data) { fs.mkdirSync(path.dirname(file), { recursive: true }); const temp = file + '.' + randomUUID(); try {
    fs.writeFileSync(temp, data, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
}
finally {
    try {
        fs.unlinkSync(temp);
    }
    catch { }
} }
function save(c) { atomic(path.join(dir, 'settings.json'), JSON.stringify(c)); return c; }
function disable() { return save({ ...read(), enabled: false, revision: randomUUID() }); }
function ps(command, input = '') { if (process.platform !== 'win32')
    throw Error('Только Windows'); const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'); const p = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-Command', command], { input, encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 65536 }); if (p.status !== 0)
    throw Error('Ошибка Windows DPAPI'); return p.stdout.trim(); }
const secretFile = () => path.join(secretDir(), 'token.dpapi');
function setToken(token) { if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token))
    throw Error('Некорректный токен'); const encrypted = ps('$ErrorActionPreference="Stop"; $s=[Console]::In.ReadToEnd(); ConvertFrom-SecureString (ConvertTo-SecureString $s -AsPlainText -Force)', token); if (!encrypted)
    throw Error('Ошибка шифрования'); atomic(secretFile(), encrypted); }
function assertStandard() { if (ps('$p=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()); $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)') !== 'False')
    throw Error('Повышенные права запрещены'); }
function getToken() { return ps('$ErrorActionPreference="Stop"; $s=ConvertTo-SecureString ([Console]::In.ReadToEnd()); $p=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try {[Runtime.InteropServices.Marshal]::PtrToStringBSTR($p)} finally {[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p)}', fs.readFileSync(secretFile(), 'utf8')); }
function configured() { try {
    return fs.existsSync(secretFile());
}
catch {
    return false;
} }
function runtime() { const portable = path.join(require('../core/config').ROOT, 'runtime', 'node', 'node.exe'); if (!fs.existsSync(portable))
    throw Error('Не найден portable Node.js'); return portable; }
function writeStatus(state, revision, reason, bot = '') {
    atomic(path.join(dir, 'status.json'), JSON.stringify({ state, revision, reason, bot, at: Date.now() }));
}
function launch() {
    const { revision } = read();
    let executable;
    try { executable = runtime(); }
    catch (error) {
        writeStatus('error', revision, 'runtime');
        throw error;
    }
    writeStatus('connecting', revision);
    const child = spawn(executable, [path.join(__dirname, 'worker.js')], {
        cwd: require('../core/config').ROOT, detached: true, windowsHide: true, stdio: 'ignore',
    });
    child.on('error', () => {
        if (read().revision !== revision) return;
        try { writeStatus('error', revision, 'spawn'); } catch { /* status file unavailable */ }
    });
    child.unref();
}
function autostart(action) { if (!['Install', 'Remove', 'Status'].includes(action) || process.platform !== 'win32')
    throw Error('Недоступно'); const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'); const p = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-File', path.join(__dirname, 'autostart.ps1'), '-Action', action], { encoding: 'utf8', windowsHide: true, timeout: 20000, maxBuffer: 65536 }); if (p.status !== 0)
    throw Error('Ошибка Планировщика Windows'); return p.stdout.trim(); }
function status() {
    const current = read();
    if (!current.enabled) return { state: 'offline', reason: 'disabled' };
    if (!current.owner) return { state: 'offline', reason: 'owner' };
    try {
        const value = JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8'));
        if ((!value.revision || value.revision === current.revision) &&
            (['error', 'unauthorized', 'conflict', 'webhook_conflict'].includes(value.state) || Date.now() - value.at < 10000)) {
            return value;
        }
    } catch { /* no worker status available */ }
    return { state: 'offline', reason: 'heartbeat' };
}
function isRemoteConversation(id) { const file = path.join(dir, 'state.sqlite'); if (!fs.existsSync(file))
    return false; const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(file, { readOnly: true }); try {
    return !!db.prepare('SELECT 1 FROM convs WHERE id=?').get(id);
}
finally {
    db.close();
} }
function audit() { try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(dir, 'state.sqlite'), { readOnly: true });
    try {
        return db.prepare('SELECT at,event FROM audit ORDER BY rowid DESC LIMIT 30').all();
    }
    finally {
        db.close();
    }
}
catch {
    return [];
} }
module.exports = { dir, read, save, disable, atomic, setToken, getToken, configured, runtime, launch, status, writeStatus, audit, assertStandard, isRemoteConversation, autostart };
