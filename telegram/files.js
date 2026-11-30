'use strict';
const { randomUUID } = require('node:crypto');
const MAX = 10 * 1024 * 1024;
const MAX_PIXELS = 16000000;
function dimensions(w, h) { if (!w || !h || w > 4096 || h > 4096 || w * h > MAX_PIXELS)
    throw Error('image dimensions'); }
// Structural type checks only. No local image decoding, extraction or execution.
function classify(bytes) {
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX)
        throw Error('size');
    if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
        if (bytes.length < 45 || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR')
            throw Error('PNG header');
        dimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
        if (!bytes.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex')))
            throw Error('PNG ending');
        return 'png';
    }
    if (bytes[0] === 255 && bytes[1] === 216) {
        if (bytes.at(-2) !== 255 || bytes.at(-1) !== 217)
            throw Error('JPEG ending');
        let pos = 2, found = false;
        while (pos + 4 < bytes.length && bytes[pos] === 255) {
            while (bytes[pos] === 255)
                pos++;
            const mark = bytes[pos++];
            if (mark === 0xda || mark === 0xd9)
                break;
            const len = bytes.readUInt16BE(pos);
            if (len < 2 || pos + len > bytes.length)
                throw Error('JPEG header');
            if ([0xc0, 0xc1, 0xc2].includes(mark)) {
                if (len < 8)
                    throw Error('JPEG SOF');
                dimensions(bytes.readUInt16BE(pos + 5), bytes.readUInt16BE(pos + 3));
                found = true;
                break;
            }
            pos += len;
        }
        if (!found)
            throw Error('JPEG dimensions');
        return 'jpg';
    }
    if (bytes.includes(0))
        throw Error('type');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text))
        throw Error('type');
    return 'txt';
}
function save(state, owner, bytes, expected) {
    const kind = classify(bytes);
    if (expected && expected !== kind)
        throw Error('type');
    const totals = state.db.prepare('SELECT count(*) n,coalesce(sum(length(bytes)),0) b FROM files WHERE owner=?').get(owner);
    if (totals.n >= 50 || totals.b + bytes.length > 100 * 1024 * 1024)
        throw Error('quota');
    const id = randomUUID();
    state.db.prepare('INSERT INTO files VALUES(?,?,?,?)').run(id, owner, kind, bytes);
    return { id, kind };
}
module.exports = { MAX, classify, save };
