'use strict';

const { readCheckedFile } = require('../workspace-permissions');

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { families, filters, inputFormats, outputFormats, familyOf, makeFlat, parseFlat, extractText, replaceText } = require('./document-formats');

const config = require('../config');
const exec = promisify(execFile);
const maxInput = 25 * 1024 * 1024;
const maxFlat = 40 * 1024 * 1024;
const formatOf = (file) => path.extname(file).slice(1).toLowerCase();

async function documentSettings() {
  const configured = config.getConfig().documents;
  if (process.platform !== 'win32') return configured || {};
  try {
    const installed = JSON.parse(await fs.readFile(config.resolvePath('data/document-tools.json'), 'utf8'));
    return { ...configured, ...installed };
  } catch { return configured || {}; }
}

async function executable(name) {
  const override = process.env['LOKALAI_' + name.toUpperCase()] || (await documentSettings())[name];
  if (override) return override;
  if (name === 'soffice' && process.platform === 'win32') {
    for (const root of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean)) {
      const candidate = path.join(root, 'LibreOffice', 'program', 'soffice.com');
      try {
        await fs.access(candidate);
        return candidate;
      } catch { /* try the next standard installation directory */ }
    }
  }
  return (name === 'python' && process.platform !== 'win32' ? 'python3' : name);
}

async function command(name, args, timeout = 45000) {
  try {
    return (await exec(await executable(name), args, { timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true })).stdout;
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Установите ' + name + ' и добавьте в PATH или задайте LOKALAI_' + name.toUpperCase());
    if (error.killed) throw new Error(name + ' не завершился за отведённое время');
    throw new Error(name + ' не смог обработать файл или превысил лимит вывода');
  }
}

async function withTemporaryFiles(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lokalai-document-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function convert(dir, source, format, kind) {
  const output = await fs.mkdtemp(path.join(dir, 'export-'));
  const profile = path.join(dir, 'profile');
  await fs.mkdir(path.join(profile, 'user'), { recursive: true });
  await fs.writeFile(path.join(profile, 'user', 'registrymodifications.xcu'), '<?xml version="1.0"?>' +
    '<oor:items xmlns:oor="http://openoffice.org/2001/registry"><item oor:path="/org.openoffice.Office.Common/Security/Scripting">' +
    '<prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item>' +
    '<item oor:path="/org.openoffice.Office.Writer/Update"><prop oor:name="Link" oor:op="fuse"><value>0</value></prop></item>' +
    '<item oor:path="/org.openoffice.Office.Calc/Content/Update"><prop oor:name="Link" oor:op="fuse"><value>0</value></prop></item></oor:items>');
  const filter = format === 'pdf' ? filters.pdf[kind] : filters[format];
  await command('soffice', [
    '-env:UserInstallation=' + pathToFileURL(profile).href, '--headless', '--norestore',
    '--convert-to', filter ? format + ':' + filter : format, '--outdir', output, source,
  ], 90000);
  const result = path.join(output, path.parse(source).name + '.' + format);
  const size = await fs.stat(result).then((stat) => stat.size).catch(() => 0);
  if (!size || size > maxFlat) throw new Error('LibreOffice не создал результат для этого формата или файл слишком большой');
  return result;
}

async function runPdf(dir, request) {
  const input = path.join(dir, 'request.json');
  await fs.writeFile(input, JSON.stringify(request), { mode: 0o600 });
  try {
    return await command('python', ['-X', 'utf8', path.join(__dirname, 'document-pdf.py'), input], 90000);
  } catch {
    throw new Error('Операция PDF не выполнена. Проверьте Python и PyMuPDF, доступность текста, диапазон страниц и длину замены');
  }
}

async function pdfOperation(dir, request) {
  const output = path.join(dir, 'edited.pdf');
  const count = Number((await runPdf(dir, { ...request, output })).trim());
  return { output, count };
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

function createDocumentTools({ sandboxRoot, allowedReadPaths = [], allowedWritePaths = [], check, protect }) {
  const readable = [...allowedReadPaths, sandboxRoot];
  const writable = [...allowedWritePaths, sandboxRoot];

  async function verifyPath(file, write = false) {
    if (typeof file !== 'string' || !file.trim() || file.includes('\x00')) throw new Error('Укажите путь к файлу');
    if (check) return check(file, write ? 'create' : 'read');
    const target = path.resolve(sandboxRoot, file);
    protect?.(target, write ? 'create' : 'read');
    const roots = write ? writable : readable;
    if (!roots.some((root) => isWithin(path.resolve(root), target))) throw new Error('Путь вне разрешённых каталогов');
    // Do not follow symlinks outside an approved root. Destinations must have a pre-existing parent.
    const real = await fs.realpath(write ? path.dirname(target) : target);
    const canonical = await Promise.all(roots.map((root) => fs.realpath(root).catch(() => null)));
    if (!canonical.some((root) => root && isWithin(root, real))) throw new Error('Путь указывает за пределы разрешённых каталогов');
    return write ? path.join(real, path.basename(target)) : real;
  }

  async function openInput(dir, input) {
    const { format, source } = await inputInfo(input);
    const copy = path.join(dir, 'source.' + format);
    if (check) await fs.writeFile(copy, readCheckedFile(check, source, maxInput), { flag: 'wx' });
    else await fs.copyFile(source, copy);
    return { format, kind: familyOf(format), copy };
  }

  async function inputInfo(input) {
    if (typeof input !== 'string') throw new Error('Укажите входной файл');
    const format = formatOf(input);
    if (!inputFormats.has(format)) throw new Error('Формат входного файла не поддерживается');
    const source = await verifyPath(input);
    const stat = await fs.stat(source);
    if (!stat.isFile() || stat.size > maxInput) throw new Error('Требуется файл до 25 МиБ');
    return { format, source };
  }

  async function saveOutput(result, output) {
    const destination = await verifyPath(output, true);
    if ((await fs.stat(result)).size > maxFlat) throw new Error('Выходной файл превышает 40 МиБ');
    check?.(destination, 'create');
    protect?.(destination, 'create');
    await fs.copyFile(result, destination, constants.COPYFILE_EXCL);
    return { path: destination, bytes: (await fs.stat(destination)).size };
  }

  function outputFormat(output, kind) {
    const format = formatOf(output);
    if (!outputFormats.has(format) || (format !== 'pdf' && familyOf(format) !== kind)) throw new Error('Выберите выходной формат того же типа или PDF');
    return format;
  }

  const tool = (name, description, properties, required, run, parallel) => ({
    name: 'document.' + name, description,
    inputSchema: { type: 'object', properties, required },
    async run(args) {
      if (Object.hasOwn(properties, 'output')) await verifyPath(args.output, true);
      return run(args);
    },
    // read-only инструменты (read/ocr) — можно исполнять параллельно (§8).
    parallel: parallel === true,
  });
  const str = { type: 'string' };
  const num = { type: 'number' };

  return [
    tool('read', 'Извлечь текст из DOCX/DOC/ODT/RTF, PPTX/PPT/ODP, XLSX/XLS/ODS, PDF, ODG или поддерживаемого Apple Pages. offset/limit позволяют читать частями.', {
      input: str, offset: num, limit: num, firstPage: num, lastPage: num,
    }, ['input'], ({ input, offset = 0, limit = 12000, firstPage, lastPage }) => withTemporaryFiles(async (dir) => {
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 20000) throw new Error('Недопустимые offset или limit');
      const { format, kind, copy } = await openInput(dir, input);
      let text;
      if (format === 'pdf') {
        const range = pageRange(firstPage, lastPage);
        text = (await documentSettings()).pdfBackend === 'pymupdf'
          ? await runPdf(dir, { operation: 'read', input: copy, first: firstPage, last: lastPage })
          : await command('pdftotext', ['-layout', '-enc', 'UTF-8', ...range, copy, '-']);
      } else {
        if (firstPage !== undefined || lastPage !== undefined) throw new Error('Диапазон страниц поддерживается только для PDF');
        const flat = await convert(dir, copy, families[kind].flat, kind);
        text = extractText(parseFlat(await fs.readFile(flat, 'utf8')), kind);
      }
      const content = text.slice(offset, offset + limit);
      return { content, next: offset + limit < text.length ? offset + limit : null,
        note: format === 'pdf' && !text.trim() ? 'Текстовый слой отсутствует. Для сканов используйте document.ocr.' : undefined };
    }), true),
    tool('ocr', 'Распознать одну страницу PDF-скана или изображение PNG/JPEG/TIFF локально. lang — например eng или rus+eng.', {
      input: str, page: num, lang: str,
    }, ['input'], ({ input, page = 1, lang = 'eng' }) => withTemporaryFiles(async (dir) => {
      if (!/^[a-z][a-z0-9_]*(?:\+[a-z][a-z0-9_]*){0,3}$/.test(lang)) throw new Error('Недопустимый код языка OCR');
      const format = formatOf(input);
      let image;
      if (format === 'pdf') {
        const { copy } = await openInput(dir, input);
        const target = path.join(dir, 'ocr');
        const range = pageRange(page, page);
        image = target + '.png';
        if ((await documentSettings()).pdfBackend === 'pymupdf') {
          await runPdf(dir, { operation: 'raster', input: copy, output: image, page });
        } else {
          await command('pdftoppm', [...range, '-scale-to', '2500', '-singlefile', '-png', copy, target]);
        }
      } else {
        if (!['png', 'jpg', 'jpeg', 'tif', 'tiff'].includes(format) || page !== 1) throw new Error('Ожидается PDF или изображение PNG/JPEG/TIFF');
        const source = await verifyPath(input);
        const stat = await fs.stat(source);
        if (!stat.isFile() || stat.size > maxInput) throw new Error('Требуется файл до 25 МиБ');
        image = path.join(dir, 'ocr.' + format);
        if (check) await fs.writeFile(image, readCheckedFile(check, source, maxInput), { flag: 'wx' });
        else await fs.copyFile(source, image);
      }
      const tessdata = (await documentSettings()).tessdataDir;
      const languageFiles = tessdata ? ['--tessdata-dir', config.resolvePath(tessdata)] : [];
      const text = await command('tesseract', [image, 'stdout', ...languageFiles, '-l', lang]);
      return { page, content: text.slice(0, 20000), truncated: text.length > 20000 };
    }), true),
    tool('convert', 'Экспортировать документ, таблицу или презентацию в совместимый формат или PDF. Pages импортируется в форматы Writer. Исходник сохраняется.', {
      input: str, output: str,
    }, ['input', 'output'], ({ input, output }) => withTemporaryFiles(async (dir) => {
      const { format, kind, copy } = await openInput(dir, input);
      const target = outputFormat(output, kind);
      if (format === 'pdf') throw new Error('Для объединения, извлечения и поворота страниц используйте document.pdf_pages');
      return saveOutput(await convert(dir, copy, target, kind), output);
    })),
    tool('create', 'Создать файл. Для текста укажите text, для презентации slides [{title,text}], для таблицы sheets [{name,rows}]. Для PDF укажите ровно один вариант содержимого.', {
      output: str, text: str, slides: { type: 'array' }, sheets: { type: 'array' },
    }, ['output'], (args) => withTemporaryFiles(async (dir) => {
      const inputs = [args.text, args.slides, args.sheets];
      if (inputs.filter((content) => content !== undefined).length !== 1) throw new Error('Укажите ровно один из text, slides, sheets');
      const kind = args.slides !== undefined ? 'slides' : args.sheets !== undefined ? 'sheet' : 'writer';
      const target = outputFormat(args.output, kind);
      const source = path.join(dir, 'source.' + families[kind].flat);
      await fs.writeFile(source, makeFlat(kind, args), 'utf8');
      return saveOutput(await convert(dir, source, target, kind), args.output);
    })),
    tool('pdf_pages', 'Собрать новый PDF из указанных диапазонов файлов, изменить порядок или повернуть страницы. inputs: [{input, first?, last?, rotate?}], страницы с 1; rotate: 0/90/180/270.', {
      output: str, inputs: { type: 'array' },
    }, ['output', 'inputs'], ({ inputs, output }) => withTemporaryFiles(async (dir) => {
      if (!Array.isArray(inputs) || !inputs.length || inputs.length > 10 || formatOf(output) !== 'pdf') {
        throw new Error('Нужны от 1 до 10 источников и выходной PDF');
      }
      const sources = [];
      let total = 0;
      for (const item of inputs) {
        const { first, last, rotate, input } = item || {};
        pageRange(first, last);
        if (rotate !== undefined && ![0, 90, 180, 270].includes(rotate)) throw new Error('Недопустимый поворот');
        const { source, format } = await inputInfo(input);
        if (format !== 'pdf') throw new Error('Ожидаются только файлы PDF');
        total += (await fs.stat(source)).size;
        if (total > maxInput) throw new Error('Совокупный размер входных PDF превышает 25 МиБ');
        const file = path.join(dir, 'part-' + sources.length + '.pdf');
        if (check) await fs.writeFile(file, readCheckedFile(check, source, maxInput), { flag: 'wx' });
        else await fs.copyFile(source, file);
        sources.push({ file, first, last, rotate });
      }
      const result = await pdfOperation(dir, { operation: 'pages', inputs: sources });
      return saveOutput(result.output, output);
    })),
    tool('replace', 'Заменить точную однострочную фразу во всех найденных текстовых блоках, сохранить отредактированную копию. Для PDF замена выполняется в области исходного текста; сканы требуют OCR.', {
      input: str, output: str, find: str, replacement: str,
    }, ['input', 'output', 'find', 'replacement'], ({ input, output, find, replacement }) => withTemporaryFiles(async (dir) => {
      const { format, kind, copy } = await openInput(dir, input);
      const target = outputFormat(output, kind);
      if (format === 'pdf') {
        if (target !== 'pdf' || typeof find !== 'string' || !find.trim() || find !== find.trim() || find.length > 1000 ||
            typeof replacement !== 'string' || replacement.length > 1000 || /[\x00-\x1f]/u.test(find + replacement)) {
          throw new Error('Для PDF укажите однострочные find и replacement и выходной PDF');
        }
        const result = await pdfOperation(dir, { operation: 'replace', input: copy, find, replacement });
        return { ...await saveOutput(result.output, output), replacements: result.count };
      }
      const flat = await convert(dir, copy, families[kind].flat, kind);
      const result = replaceText(parseFlat(await fs.readFile(flat, 'utf8')), find, replacement);
      const edited = path.join(dir, 'edited.' + families[kind].flat);
      await fs.writeFile(edited, result.xml, 'utf8');
      return { ...await saveOutput(await convert(dir, edited, target, kind), output), replacements: result.replacements };
    })),
  ];
}

function pageRange(first, last) {
  if ([first, last].some((page) => page !== undefined && (!Number.isSafeInteger(page) || page < 1 || page > 100000)) ||
      (first !== undefined && last !== undefined && first > last)) throw new Error('Недопустимый диапазон страниц');
  return [...(first === undefined ? [] : ['-f', String(first)]), ...(last === undefined ? [] : ['-l', String(last)])];
}

module.exports = { createDocumentTools, inputFormats, maxInput };
