'use strict';
// Файловая система в песочнице (ARCHITECTURE.md §8, §10).
//
// Правила путей:
//   - относительные пути разрешаются относительно sandboxRoot;
//   - абсолютные пути должны лежать в одном из разрешённых корней;
//   - чтение: sandboxRoot + allowedReadPaths;
//     запись: sandboxRoot + allowedWritePaths (по умолчанию песочница).
const fs = require('fs');
const { readCheckedFile } = require('../workspace-permissions');
const path = require('path');

// p лежит в корне root (Windows — case-insensitive сравнение).
function absUnder(p, root) {
  const relative = path.relative(root, p);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function inRoots(resolved, roots) {
  for (const r of roots || []) {
    if (absUnder(resolved, r)) return true;
  }
  return false;
}

// The destination is never a scratch buffer. Validate the staged bytes and
// recheck the authorized destination just before the same-directory commit.
function commitFile(target, bytes, original, recheck) {
  const {writeAtomic} = require('../settings-center');
  let staged;
  writeAtomic(target,bytes,{
    writeFileSync(file, data) {
      const fd = fs.openSync(file,'wx+',0o600);
      try {
        staged = fs.fstatSync(fd);
        fs.writeFileSync(fd,data);
        fs.fsyncSync(fd);
        if (fs.fstatSync(fd).size !== bytes.length) throw new Error('Записаны не все данные');
        const block = Buffer.alloc(Math.min(bytes.length,65536));
        for (let offset=0;offset<bytes.length;) {
          const n = fs.readSync(fd,block,0,Math.min(block.length,bytes.length-offset),offset);
          if (!n || !block.subarray(0,n).equals(bytes.subarray(offset,offset+n)))
            throw new Error('Содержимое временного файла изменилось');
          offset+=n;
        }
        if (original) fs.fchmodSync(fd,original.mode & 0o777);
      } finally { fs.closeSync(fd); }
    },
    renameSync(file) {
      recheck();
      const current = fs.lstatSync(file);
      if (!current.isFile() || current.nlink !== 1 || current.ino !== staged.ino || current.dev !== staged.dev)
        throw new Error('Временный файл был заменён');
      // link is exclusive. A concurrent creator must never be overwritten.
      if (original) fs.renameSync(file,target);
      else fs.linkSync(file,target);
    },
    existsSync(file) {
      const current = staged && fs.lstatSync(file,{throwIfNoEntry:false});
      return current && staged.ino === current.ino && staged.dev === current.dev;
    },
    unlinkSync:file=>fs.unlinkSync(file),
  });
}

function createFsTools(opts = {}) {
  const sandboxRoot = opts.sandboxRoot || 'data/projects';
  const allowedReadPaths = (opts.allowedReadPaths || []).concat(sandboxRoot);
  const allowedWritePaths = (opts.allowedWritePaths || []).concat(sandboxRoot);
  const maxReadChars = opts.maxReadChars || 20000;

  function checkRead(p) {
    if (opts.check) return opts.check(p, 'read');
    const resolved = path.resolve(sandboxRoot, String(p).trim().replace(/\\/g, '/'));
    if (!inRoots(resolved, allowedReadPaths)) throw new Error('путь вне разрешённых для чтения: ' + resolved);
    return opts.protect ? opts.protect(resolved, 'read') : resolved;
  }
  function checkWrite(p, operation = 'write') {
    if (opts.check) return opts.check(p, operation);
    const resolved = path.resolve(sandboxRoot, String(p).trim().replace(/\\/g, '/'));
    if (!inRoots(resolved, allowedWritePaths)) throw new Error('путь вне разрешённых для записи: ' + resolved);
    return opts.protect ? opts.protect(resolved, operation === 'write' ? 'edit' : operation) : resolved;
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
        const buf = opts.check ? readCheckedFile(opts.check, resolved, 25 * 1024 * 1024) : fs.readFileSync(resolved);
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
        const target = opts.check ? opts.check(args.path || '.', 'list') : args.path ? checkRead(args.path) : path.resolve(sandboxRoot);
        opts.protect?.(target, 'list');
        const st = fs.statSync(target);
        if (!st.isDirectory()) throw new Error('не каталог: ' + target);
        const entries = fs
          .readdirSync(target, { withFileTypes: true })
          .map((e) => {
            let size = null;
            try {
              const info = fs.lstatSync(path.join(target, e.name));
              if (!info.isSymbolicLink()) size = info.size;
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
      run(args, { createOnly = false } = {}) {
        const resolved = checkWrite(args.path, createOnly ? 'create' : 'write');
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        const existing = fs.lstatSync(resolved,{throwIfNoEntry:false});
        if (existing && createOnly) throw Object.assign(new Error('Файл уже существует'),{code:'EEXIST'});
        if (existing && (!existing.isFile() || existing.nlink !== 1))
          throw new Error('Запись требует обычный файл без ссылок либо новый путь');
        const verify = () => {
          if (opts.check && opts.check(resolved,existing?'edit':'create') !== resolved)
            throw new Error('Путь изменился перед записью');
          if (!opts.check && checkWrite(args.path,existing?'edit':'create') !== resolved)
            throw new Error('Путь изменился перед записью');
          if (!existing) return;
          const fd = fs.openSync(resolved,fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
          try {
            const stat = fs.fstatSync(fd);
            const current = fs.lstatSync(resolved);
            if (!current.isFile() || !stat.isFile() || stat.nlink !== 1 || stat.ino !== current.ino || stat.dev !== current.dev ||
                existing.ino !== stat.ino || existing.dev !== stat.dev || existing.ctimeMs !== stat.ctimeMs)
              throw new Error('Файл изменился перед записью');
          } finally { fs.closeSync(fd); }
        };
        verify();
        commitFile(resolved,Buffer.from(args.content,'utf8'),existing,verify);
        return { path: resolved, bytes: Buffer.byteLength(args.content) };
      },
    },
    {
      name: 'fs.edit',
      description: 'Замени один точный фрагмент существующего UTF-8 файла. Если совпадений ноль или несколько, файл сохраняется без изменений.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' }, before: { type: 'string' }, after: { type: 'string' } },
        required: ['path', 'before', 'after'],
      },
      run({ path: file, before, after }) {
        if (!before || before === after || before.includes('\0') || after.includes('\0') ||
            Buffer.byteLength(before) + Buffer.byteLength(after) > 1024 * 1024) {
          throw new Error('Укажите непустой исходный фрагмент и отличающуюся замену до 1 МБ');
        }
        const target = checkRead(file);
        checkWrite(target, 'edit');
        function verify(fd) {
          checkRead(target);
          checkWrite(target, 'edit');
          const info = fs.lstatSync(target);
          const opened = fs.fstatSync(fd);
          if (!info.isFile() || info.nlink !== 1 || opened.ino !== info.ino || opened.dev !== info.dev ||
              path.relative(target, fs.realpathSync.native(target)) !== '' || info.size > 1024 * 1024) {
            throw new Error('Редактирование требует обычный файл без ссылок размером до 1 МБ');
          }
        }
        if (!fs.lstatSync(target).isFile()) throw new Error('Для редактирования нужен обычный файл');
        let fd = fs.openSync(target, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
        try {
          verify(fd);
          const size = fs.fstatSync(fd).size;
          if (size > 1024 * 1024) throw new Error('Файл превышает 1 МБ');
          const bytes = Buffer.alloc(size);
          if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) {
            throw new Error('Файл изменился во время чтения');
          }
          const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
          if (content.includes('\0')) throw new Error('Ожидается текстовый файл UTF-8');
          const offset = content.indexOf(before);
          if (offset < 0 || content.indexOf(before, offset + 1) >= 0) {
            throw new Error('Нужно ровно одно совпадение. Прочитайте файл и уточните исходный фрагмент.');
          }
          const result = Buffer.from(content.slice(0, offset) + after + content.slice(offset + before.length), 'utf8');
          if (result.length > 1024 * 1024) throw new Error('Результат редактирования превышает 1 МБ');
          const original = fs.fstatSync(fd);
          commitFile(target,result,original,()=>{
            verify(fd);
            const latest = Buffer.alloc(bytes.length);
            if (fs.fstatSync(fd).size !== bytes.length || fs.readSync(fd,latest,0,latest.length,0) !== bytes.length ||
                !latest.equals(bytes)) throw new Error('Файл изменился после чтения');
            // Windows can reject replacement while our own read/write handle is open.
            fs.closeSync(fd);
            fd = undefined;
            checkRead(target);
            checkWrite(target, 'edit');
            const current = fs.lstatSync(target);
            if (!current.isFile() || current.nlink !== 1 || current.ino !== original.ino ||
                current.dev !== original.dev || current.ctimeMs !== original.ctimeMs)
              throw new Error('Файл изменился перед заменой');
          });
          return { path: target, replacements: 1, bytes: result.length };
        } finally { if (fd !== undefined) fs.closeSync(fd); }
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
        const resolved = checkWrite(args.path, 'create');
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
        const from = opts.check ? opts.check(args.from, 'delete') : checkRead(args.from);
        opts.protect?.(from, 'delete');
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
        const resolved = checkWrite(args.path, 'delete');
        const st = fs.statSync(resolved);
        fs.rmSync(resolved, { recursive: st.isDirectory(), force: true });
        return { path: resolved, wasDir: st.isDirectory() };
      },
    },
  ];
}

module.exports = { createFsTools };