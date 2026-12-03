'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const roots = ['core', 'main', 'renderer', 'telegram', 'package.json', 'package-lock.json'];
const maxAsset = 8 * 1024 * 1024;
const maxDecoded = 32 * 1024 * 1024;

function validFile(name) {
  const segments = name.split('/');
  return roots.includes(segments[0]) &&
    ['package.json', 'package-lock.json'].includes(segments[0]) === (segments.length === 1) &&
    segments.every((part) => /^[\w][\w .-]*$/.test(part) && !/[. ]$/.test(part) &&
      !/^(?:con|nul|prn|aux|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part));
}

function pack(source, output) {
  const files = [];
  function visit(name) {
    const target = path.join(source, name);
    const stat = fs.lstatSync(target);
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      for (const child of fs.readdirSync(target).sort()) visit(name + '/' + child);
    } else {
      if (!stat.isFile() || !validFile(name)) throw new Error('Unsupported packaged file: ' + name);
      files.push([name, fs.readFileSync(target).toString('base64')]);
    }
  }
  roots.forEach(visit);
  const bytes = Buffer.from(JSON.stringify({ format: 1, files }));
  if (bytes.length > maxDecoded) throw new Error('Update bundle exceeds size limit');
  const zipped = zlib.gzipSync(bytes, { level: 9 });
  if (zipped.length > maxAsset) throw new Error('Update asset exceeds size limit');
  fs.writeFileSync(output, zipped);
}

function unpack(bytes, destination) {
  if (bytes.length > maxAsset) throw new Error('Слишком большой пакет обновления');
  const data = JSON.parse(zlib.gunzipSync(bytes, { maxOutputLength: maxDecoded }).toString('utf8'));
  if (data.format !== 1 || !Array.isArray(data.files) || data.files.length > 3000) throw new Error('Неизвестный формат обновления');
  const seen = new Set();
  for (const row of data.files) {
    if (!Array.isArray(row) || row.length !== 2) throw new Error('Повреждён пакет обновления');
    const [name, content] = row;
    if (typeof name !== 'string' || !validFile(name) || seen.has(name.toLowerCase()) ||
        typeof content !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(content) || content.length % 4) {
      throw new Error('Недопустимый путь или данные в пакете обновления');
    }
    seen.add(name.toLowerCase());
    const file = path.join(destination, ...name.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(content, 'base64'), { flag: 'wx' });
  }
  for (const file of ['package.json', 'package-lock.json', 'main/main.js', 'renderer/index.html']) {
    if (!seen.has(file)) throw new Error('Пакет обновления неполный');
  }
  for (const root of roots) if (!fs.existsSync(path.join(destination, root))) throw new Error('Пакет обновления неполный');
}

if (require.main === module) pack(process.argv[2], process.argv[3]);
module.exports = { roots, maxAsset, maxDecoded, pack, unpack };
