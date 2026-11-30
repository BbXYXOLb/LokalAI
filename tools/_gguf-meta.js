'use strict';
// Одноразово: извлечь значение метаданных GGUF (например general.chat_template)
// поиском ключа в начале файла — без полного разбора формата v3.
const fs = require('fs');
const f = process.argv[2];
const keyName = process.argv[3] || 'chat_template';
const fd = fs.openSync(f, 'r');
const N = 32 << 20; // 32 МБ — метаданные в начале файла
const bufAll = Buffer.alloc(N);
const got = fs.readSync(fd, bufAll, 0, N, 0);
fs.closeSync(fd);
const buf = bufAll.subarray(0, got);
if (buf.toString('ascii', 0, 4) !== 'GGUF') throw new Error('не GGUF');
const needle = Buffer.from(keyName, 'utf8');
let off = -1;
const hits = [];
while ((off = buf.indexOf(needle, off + 1)) >= 0) hits.push(off);
console.log('вхождений "' + keyName + '": ' + hits.length);
for (const hit of hits) {
  // Ключ как GGUF-строка: [u64 len][bytes][0x00]. len должен совпадать с длиной ключа.
  const start = hit - 8;
  if (start < 0) continue;
  const len = buf.readBigUInt64LE(start);
  if (len !== needle.length) continue;
  const keyFull = buf.slice(hit, hit + needle.length).toString('utf8');
  let p = hit + needle.length + 1; // ключ + null
  const type = buf.readUInt32LE(p);
  p += 4;
  if (type !== 8) {
    console.log('@' + hit + ' ключ "' + keyFull + '" type=' + type + ' (не строка) — пропускаем');
    continue;
  }
  const vlen = Number(buf.readBigUInt64LE(p));
  p += 8;
  if (p + vlen > buf.length) {
    console.log('@' + hit + ' ключ "' + keyFull + '": значение ' + vlen + ' байт выходит за буфер');
    continue;
  }
  console.log('\n=== ' + keyFull + ' (' + vlen + ' chars) @' + hit + ' ===');
  console.log(buf.slice(p, p + vlen).toString('utf8'));
}
console.log('\n[done]');
