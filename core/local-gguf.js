'use strict';

const fs = require('node:fs');
const path = require('node:path');
const port = 18080;

function select(executable, model) {
  if (!path.isAbsolute(executable) || !/^llama-server(?:\.exe)?$/i.test(path.basename(executable)) ||
      !fs.statSync(executable).isFile()) throw new Error('Выберите установленный llama-server');
  if (!path.isAbsolute(model) || !/\.gguf$/i.test(model) || !fs.statSync(model).isFile()) {
    throw new Error('Выберите локальный файл GGUF');
  }
  const header = Buffer.alloc(8);
  const fd = fs.openSync(model, 'r');
  try {
    if (fs.readSync(fd, header, 0, header.length, 0) !== header.length || header.toString('ascii', 0, 4) !== 'GGUF' ||
        ![2, 3].includes(header.readUInt32LE(4))) throw new Error('Файл не является поддерживаемым GGUF');
  } finally { fs.closeSync(fd); }
  return { executable, model };
}

function argv(selection) {
  const { executable, model } = select(selection.executable, selection.model);
  return [executable, '--model', model, '--alias', path.basename(model, path.extname(model)), '--host', '127.0.0.1',
    '--port', String(port), '--ctx-size', '4096', '--jinja'];
}

module.exports = { select, argv, port };
