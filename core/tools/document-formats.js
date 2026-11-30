'use strict';

const { DOMParser, XMLSerializer } = require('@xmldom/xmldom');

const ns = {
  office: 'urn:oasis:names:tc:opendocument:xmlns:office:1.0',
  text: 'urn:oasis:names:tc:opendocument:xmlns:text:1.0',
  draw: 'urn:oasis:names:tc:opendocument:xmlns:drawing:1.0',
  table: 'urn:oasis:names:tc:opendocument:xmlns:table:1.0',
  svg: 'urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0',
};
const families = {
  writer: { flat: 'fodt', body: 'text', mime: 'text', formats: ['docx', 'doc', 'odt', 'rtf'] },
  slides: { flat: 'fodp', body: 'presentation', mime: 'presentation', formats: ['pptx', 'ppt', 'odp'] },
  sheet: { flat: 'fods', body: 'spreadsheet', mime: 'spreadsheet', formats: ['xlsx', 'xls', 'ods'] },
  drawing: { flat: 'fodg', body: 'drawing', mime: 'graphics', formats: ['odg'] },
};
const filters = {
  pdf: { writer: 'writer_pdf_Export', slides: 'impress_pdf_Export', sheet: 'calc_pdf_Export', drawing: 'draw_pdf_Export' },
  docx: 'Office Open XML Text', doc: 'MS Word 97', rtf: 'Rich Text Format',
  pptx: 'Impress MS PowerPoint 2007 XML', ppt: 'MS PowerPoint 97',
  xlsx: 'Calc MS Excel 2007 XML', xls: 'MS Excel 97',
};
const officeFormats = Object.values(families).flatMap((family) => family.formats);
const inputFormats = new Set([...officeFormats, 'pdf', 'pages']);
const outputFormats = new Set([...officeFormats, 'pdf']);

function familyOf(format) {
  if (format === 'pages') return 'writer';
  if (format === 'pdf') return 'drawing';
  return Object.keys(families).find((kind) => families[kind].formats.includes(format));
}

const escape = (text) => String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const paragraph = (text) => '<text:p>' + escape(text) + '</text:p>';
const paragraphs = (text) => text.split(/\r?\n/).map(paragraph).join('');

function makeFlat(kind, args) {
  const family = families[kind];
  let body;
  if (kind === 'writer') {
    if (typeof args.text !== 'string' || !args.text.trim()) throw new Error('Укажите text документа');
    body = paragraphs(args.text);
  } else if (kind === 'slides') {
    if (!Array.isArray(args.slides) || !args.slides.length || args.slides.length > 100) throw new Error('Укажите от 1 до 100 слайдов');
    body = args.slides.map((slide, index) => {
      if (typeof slide?.title !== 'string' || typeof slide?.text !== 'string') throw new Error('Для слайда укажите title и text');
      const frame = (text, y, height) => '<draw:frame svg:x="1.5cm" svg:y="' + y + 'cm" svg:width="24cm" svg:height="' + height + 'cm"><draw:text-box>' + text + '</draw:text-box></draw:frame>';
      return '<draw:page draw:name="Slide ' + (index + 1) + '">' + frame('<text:h text:outline-level="1">' + escape(slide.title) + '</text:h>', 1, 2) +
        frame(paragraphs(slide.text), 4, 12) + '</draw:page>';
    }).join('');
  } else if (kind === 'sheet') {
    if (!Array.isArray(args.sheets) || !args.sheets.length || args.sheets.length > 20) throw new Error('Укажите от 1 до 20 листов');
    body = args.sheets.map((sheet) => {
      if (typeof sheet?.name !== 'string' || !sheet.name.trim() || !Array.isArray(sheet.rows) || sheet.rows.length > 5000) {
        throw new Error('Для листа укажите name и rows, до 5000 строк');
      }
      const rows = sheet.rows.map((row) => {
        if (!Array.isArray(row) || row.length > 100) throw new Error('Допускается до 100 ячеек в строке');
        return '<table:table-row>' + row.map((cell) => {
          if (typeof cell === 'number' && Number.isFinite(cell)) {
            return '<table:table-cell office:value-type="float" office:value="' + cell + '"/>';
          }
          if (typeof cell === 'boolean') return '<table:table-cell office:value-type="boolean" office:boolean-value="' + cell + '"/>';
          if (cell !== null && typeof cell !== 'string') throw new Error('Ячейка должна быть строкой, числом, булевым значением или null');
          return '<table:table-cell office:value-type="string">' + paragraph(cell ?? '') + '</table:table-cell>';
        }).join('') + '</table:table-row>';
      }).join('');
      return '<table:table table:name="' + escape(sheet.name) + '">' + rows + '</table:table>';
    }).join('');
  } else {
    throw new Error('Для создания используйте документ, презентацию или таблицу');
  }
  const declarations = Object.entries(ns).map(([prefix, value]) => 'xmlns:' + prefix + '="' + value + '"').join(' ');
  const xml = '<?xml version="1.0" encoding="UTF-8"?><office:document ' + declarations +
    ' office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.' + family.mime + '"><office:body><office:' +
    family.body + '>' + body + '</office:' + family.body + '></office:body></office:document>';
  if (Buffer.byteLength(xml) > 2 * 1024 * 1024 || /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/u.test(xml)) throw new Error('Недопустимые символы или слишком большой документ');
  return xml;
}

function parseFlat(xml) {
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) throw new Error('DTD и XML-сущности запрещены');
  return new DOMParser().parseFromString(xml, 'application/xml');
}

const elements = (doc, prefix, name) => Array.from(doc.getElementsByTagNameNS(ns[prefix], name));
function blocks(node) {
  return elements(node, 'text', '*').filter((el) => el.localName === 'p' || el.localName === 'h');
}
function paragraphText(node) {
  if (node.nodeType === 3 || node.nodeType === 4) return node.data;
  if (node.namespaceURI === ns.text) {
    if (node.localName === 's') return ' '.repeat(Math.min(1000, Number(node.getAttributeNS(ns.text, 'c')) || 1));
    if (node.localName === 'tab') return '\t';
    if (node.localName === 'line-break') return '\n';
  }
  return Array.from(node.childNodes || [], paragraphText).join('');
}

function extractText(doc, kind) {
  const text = (node) => blocks(node).map(paragraphText).join('\n');
  const body = elements(doc, 'office', 'body')[0];
  if (!body) throw new Error('Отсутствует содержимое документа');
  if (kind === 'slides' || kind === 'drawing') {
    return elements(body, 'draw', 'page').map((page, i) => '[Страница ' + (i + 1) + ']\n' + text(page)).join('\n\n');
  }
  if (kind === 'sheet') {
    return elements(body, 'table', 'table').map((sheet) => {
      const rows = elements(sheet, 'table', 'table-row').slice(0, 5000).map((row) => {
        return elements(row, 'table', 'table-cell').slice(0, 100).map((cell) =>
          text(cell) || cell.getAttributeNS(ns.office, 'value') || cell.getAttributeNS(ns.office, 'boolean-value') || cell.getAttributeNS(ns.office, 'string-value')
        ).join('\t').trimEnd();
      });
      return '[Лист: ' + sheet.getAttributeNS(ns.table, 'name') + ']\n' + rows.join('\n');
    }).join('\n\n');
  }
  return text(body);
}

function replaceText(doc, find, replacement) {
  if (typeof find !== 'string' || !find || find.length > 1000 || typeof replacement !== 'string' || replacement.length > 10000 ||
      /[\x00-\x1f\ufffe\uffff]/u.test(find + replacement)) throw new Error('Укажите однострочные find и replacement');
  const body = elements(doc, 'office', 'body')[0];
  if (!body) throw new Error('Отсутствует содержимое документа');
  let replacements = 0;
  for (const block of blocks(body)) {
    if (block.parentNode?.hasAttributeNS(ns.table, 'formula')) continue;
    const nodes = [];
    function collect(node) {
      if (node.nodeType === 3) nodes.push(node);
      else if (node.namespaceURI === ns.text && ['s', 'tab', 'line-break'].includes(node.localName)) nodes.push(null);
      else for (const child of Array.from(node.childNodes || [])) collect(child);
    }
    collect(block);
    const plain = nodes.map((node) => node ? node.data : '\x00').join('');
    const matches = [];
    for (let index = plain.indexOf(find); index >= 0; index = plain.indexOf(find, index + find.length)) matches.push(index);
    for (const index of matches.reverse()) {
      let start = 0;
      for (const node of nodes) {
        const end = start + (node?.data.length ?? 1);
        if (node && start < index + find.length && end > index) {
          node.data = node.data.slice(0, Math.max(0, index - start)) +
            (start <= index ? replacement : '') + node.data.slice(Math.min(end - start, index + find.length - start));
        }
        if (end >= index + find.length) break;
        start = end;
      }
      replacements++;
    }
  }
  if (!replacements) throw new Error('Текст для замены не найден');
  return { xml: new XMLSerializer().serializeToString(doc), replacements };
}

module.exports = { families, filters, inputFormats, outputFormats, familyOf, makeFlat, parseFlat, extractText, replaceText };
