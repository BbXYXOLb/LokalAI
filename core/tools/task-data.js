'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { writeAtomic } = require('../settings-center');

const identifier = /^[\p{L}\p{N}_ -]{1,80}$/u;
const sensitive = /(?:token|secret|password|passwd|cookie|authorization|credential|api.?key|private.?key|session.?id|local.?storage)/iu;
const fields = (columns) => {
  if (!Array.isArray(columns) || !columns.length || columns.length > 100 ||
      columns.some((field) => typeof field !== 'string' || !identifier.test(field) || sensitive.test(field)) ||
      new Set(columns).size !== columns.length) throw new Error('Укажите уникальные столбцы без ключей, токенов и данных сессии');
  return columns;
};

function datasetName(name) {
  if (typeof name !== 'string' || !identifier.test(name)) throw new Error('Недопустимое имя набора данных');
  return name;
}

function projection({ dataset, key, columns }) {
  datasetName(dataset);
  fields(columns);
  if (!columns.includes(key)) throw new Error('Ключ записи должен входить в columns');
  return { dataset, key, columns };
}

function prepare(input, values) {
  const { dataset, key, columns } = projection(input);
  if (!Array.isArray(values) || values.length > 5000) throw new Error('Ожидается партия до 5000 объектов');
  const rows = [];
  let bytes = 0;
  for (const row of values) {
    if (!row || Array.isArray(row) || typeof row !== 'object') throw new Error('Запись должна быть объектом');
    const id = Object.hasOwn(row, key) ? row[key] : undefined;
    if (!(typeof id === 'string' && id.trim() && id.length <= 512) && !Number.isSafeInteger(id)) throw new Error('У записи отсутствует устойчивый ключ');
    const selected = Object.fromEntries(columns.filter((name) => Object.hasOwn(row, name)).map((name) => {
      const value = row[name];
      if (value !== null && !['string', 'number', 'boolean'].includes(typeof value) ||
          typeof value === 'number' && !Number.isFinite(value) ||
          typeof value === 'string' && (value.length > 20000 || /^(?:Bearer\s+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.)/i.test(value))) {
        throw new Error('Столбцы должны содержать простые значения без авторизационных данных');
      }
      return [name, value];
    }));
    bytes += Buffer.byteLength(JSON.stringify(selected));
    if (bytes > 8 * 1024 * 1024) throw new Error('Партия превышает 8 МиБ. Сохраните её частями');
    rows.push([String(id).trim(), selected]);
  }
  return { dataset, rows };
}

function createTaskData({ store, convId, owner, check, changed, authorize = () => {} }) {
  function saveBatch(batch) {
    authorize();
    const result = store.mergeDataset(convId, owner, batch.dataset, batch.rows);
    changed?.(result, batch);
    return result;
  }

  const str = { type: 'string' };
  const columns = { type: 'array', items: str };
  const spec = { dataset: str, key: str, columns };
  const tools = [
    { name: 'data.save', description: 'Сохранить или дополнить набор SQLite. Повторный ключ обновляет выбранные поля.',
      inputSchema: { type: 'object', properties: { ...spec, records: { type: 'array' } }, required: ['dataset', 'key', 'columns', 'records'] },
      run(args) { return saveBatch(prepare(args, args.records)); } },
    { name: 'data.read', description: 'Просмотреть наборы или читать записи страницами. query ищет по данным, next передаётся как after.',
      inputSchema: { type: 'object', properties: { dataset: str, query: str, after: str, limit: { type: 'integer' } } },
      run({ dataset, query = '', after = null, limit = 20 }) {
        authorize();
        if (!dataset) return { datasets: store.listDatasets(convId, owner) };
        if (query.length > 200 || (after?.length ?? 0) > 512 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Недопустимые параметры чтения');
        return store.readDataset(convId, owner, datasetName(dataset), after, query, limit);
      } },
    { name: 'data.export', description: 'Создать JSON, CSV или XLSX из накопленного набора. Для контрольных экспортов используйте новый путь.',
      inputSchema: { type: 'object', properties: { dataset: str, columns, output: str }, required: ['dataset', 'columns', 'output'] },
      async run(args, context) {
        authorize();
        const { dataset, output } = args;
        datasetName(dataset);
        const cols = fields(args.columns);
        const format = path.extname(output).toLowerCase();
        if (!['.json', '.csv', '.xlsx'].includes(format)) throw new Error('Поддерживаются JSON, CSV и XLSX');
        const target = check(output, 'create');
        if (fs.existsSync(target)) throw new Error('Файл экспорта уже существует. Выберите новый путь');
        const rows = [];
        let after = null;
        let bytes = 0;
        do {
          context?.signal?.throwIfAborted();
          const page = store.readDataset(convId, owner, dataset, after, '', 100);
          for (const row of page.rows) {
            const values = cols.map((key) => Object.hasOwn(row, key) ? row[key] : '');
            bytes += Buffer.byteLength(JSON.stringify(values));
            if (bytes > 24 * 1024 * 1024) throw new Error('Экспорт превышает 24 МиБ. Разделите набор');
            rows.push(values);
          }
          after = page.next;
        } while (after !== null);
        if (!rows.length) throw new Error('В наборе нет записей для экспорта');
        if (format === '.xlsx') {
          const documents = require('./documents').createDocumentTools({ sandboxRoot: path.dirname(target), check });
          const create = documents.find(({ name }) => name === 'document.create');
          await create.run({ output, sheets: [{ name: 'Данные', rows: [cols, ...rows] }] });
        } else {
          const csvCell = (value) => {
            const text = String(value ?? '');
            return '"' + (/^[\s]*[=+@-]/.test(text) && typeof value === 'string' ? "'" : '') + text.replaceAll('"', '""') + '"';
          };
          const text = format === '.json' ? JSON.stringify(rows.map((row) => Object.fromEntries(cols.map((key, index) => [key, row[index]]))), null, 2) + '\n' :
            [cols, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
          writeAtomic(target, text, { ...fs, renameSync(temp, destination) {
            if (check(output, 'create') !== destination) throw new Error('Путь экспорта изменился');
            fs.linkSync(temp, destination);
          } });
        }
        return { path: target, count: rows.length };
      } },
  ];
  return { owner: JSON.stringify([convId, owner]), saveBatch, tools };
}

module.exports = { createTaskData, projection, prepare };
