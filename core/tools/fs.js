'use strict';
// Файловая система в песочнице (ARCHITECTURE.md §8, §10).
//
// Правила путей:
//   - относительные пути разрешаются относительно sandboxRoot;
//   - абсолютные пути должны лежать в одном из разрешённых корней;
//   - чтение: sandboxRoot + allowedReadPaths;
//     запись: sandboxRoot + allowedWritePaths (по умолчанию песочница).
const fs = require('fs');
const path = require('path');

// p лежит в корне root (Windows — case-insensitive сравнение).
function absUnder(p, root) {
  const r = path.resolve(root);
  const p2 = path.resolve(p);
  if (p2 === r) return true;
  return p2.toLowerCase().startsWith(r.toLowerCase() + path.sep);
}

function inRoots(resolved, roots) {
  for (const r of roots || []) {
    if (absUnder(resolved, r)) return true;
  }
  return false;
}

function createFsTools(opts = {}) {
  const sandboxRoot = opts.sandboxRoot || 'data/projects';
  const allowedReadPaths = (opts.allowedReadPaths || []).concat(sandboxRoot);
  const allowedWritePaths = (opts.allowedWritePaths || []).concat(sandboxRoot);
  const maxReadChars = opts.maxReadChars || 20000;

  function checkRead(p) {
    const resolved = path.resolve(sandboxRoot, String(p).trim().replace(/\\/g, '/'));
    if (!inRoots(resolved, allowedReadPaths)) throw new Error('путь вне разрешённых для чтения: ' + resolved);
    return resolved;
  }
  function checkWrite(p) {
    const resolved = path.resolve(sandboxRoot, String(p).trim().replace(/\\/g, '/'));
    if (!inRoots(resolved, allowedWritePaths)) throw new Error('путь вне разрешённых для записи: ' + resolved);
    return resolved;
  }

  return [
    {
      name: 'fs.read',
      parallel: true, // read-only: можно исполнять параллельно (ARCHITECTURE.md §8)
      description: 'Прочитать текстовый файл. Путь относительный (к песочнице) или абсолютный (в разрешённых корнях).',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Путь к файлу' } },
        required: ['path'],
      },
      run(args) {
        const resolved = checkRead(args.path);
        const st = fs.statSync(resolved);
        if (st.isDirectory()) throw new Error('это каталог, не файл: ' + resolved);
        const buf = fs.readFileSync(resolved);
        let content = buf.toString('utf8');
        let truncated = false;
        if (content.length > maxReadChars) {
          content = content.slice(0, maxReadChars);
          truncated = true;
        }
        return { path: resolved, size: st.size, bytes: buf.length, truncated, content };
      },
    },
    {
      name: 'fs.list',
      parallel: true, // read-only: можно исполнять параллельно (ARCHITECTURE.md §8)
      description: 'Список файлов и каталогов в директории.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Каталог (по умолчанию песочница)' } },
      },
      run(args) {
        const target = args.path ? checkRead(args.path) : path.resolve(sandboxRoot);
        const st = fs.statSync(target);
        if (!st.isDirectory()) throw new Error('не каталог: ' + target);
        const entries = fs
          .readdirSync(target, { withFileTypes: true })
          .map((e) => {
            let size = null;
            try {
              size = fs.statSync(path.join(target, e.name)).size;
            } catch (err) {
              /* ignore */
            }
            return { name: e.name, type: e.isDirectory() ? 'dir' : 'file', size };
          })
          .sort((a, b) => a.name.localeCompare(b.name));
        return { path: target, entries };
      },
    },
    {
      name: 'fs.write',
      description: 'Записать текстовый файл (создаёт или перезаписывает). Каталог создаётся автоматически.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Путь к файлу' },
          content: { type: 'string', description: 'Содержимое' },
        },
        required: ['path', 'content'],
      },
      run(args) {
        const resolved = checkWrite(args.path);
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        fs.writeFileSync(resolved, args.content, 'utf8');
        return { path: resolved, bytes: Buffer.byteLength(args.content) };
      },
    },
    {
      name: 'fs.mkdir',
      description: 'Создать каталог (включая родительские).',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Путь к каталогу' } },
        required: ['path'],
      },
      run(args) {
        const resolved = checkWrite(args.path);
        fs.mkdirSync(resolved, { recursive: true });
        return { path: resolved };
      },
    },
    {
      name: 'fs.move',
      description: 'Переместить/переименовать файл или каталог.',
      inputSchema: {
        type: 'object',
        properties: {
          from: { type: 'string', description: 'Исходный путь' },
          to: { type: 'string', description: 'Новый путь' },
        },
        required: ['from', 'to'],
      },
      run(args) {
        const from = checkRead(args.from);
        const to = checkWrite(args.to);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.renameSync(from, to);
        return { from, to };
      },
    },
    {
      name: 'fs.delete',
      description: 'Удалить файл или каталог (каталог — рекурсивно).',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Путь к файлу/каталогу' } },
        required: ['path'],
      },
      run(args) {
        const resolved = checkWrite(args.path);
        const st = fs.statSync(resolved);
        fs.rmSync(resolved, { recursive: st.isDirectory(), force: true });
        return { path: resolved, wasDir: st.isDirectory() };
      },
    },
  ];
}

module.exports = { createFsTools };