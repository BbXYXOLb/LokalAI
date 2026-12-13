'use strict';

function parseRecords(source) {
  const rows = JSON.parse(source);
  if (!Array.isArray(rows) || rows.some((row) => !row || Array.isArray(row) || typeof row !== 'object')) {
    throw new Error('Ожидается JSON-массив записей');
  }
  return rows;
}

function recordId(row, key) {
  if (!Object.hasOwn(row, key)) throw new Error('У записи отсутствует ключ ' + key);
  const id = row[key];
  if ((typeof id !== 'string' || !id.trim()) && !Number.isSafeInteger(id)) throw new Error('Некорректный ключ записи');
  return String(id).trim();
}

function mergeRecords(previous, batch, key) {
  if (!/^[\p{L}\p{N}_ -]{1,80}$/u.test(key)) throw new Error('Некорректное имя ключа записи');
  if (!Array.isArray(batch) || !batch.length) throw new Error('Передайте непустую партию записей');
  const records = new Map(previous.map((row) => [recordId(row, key), row]));
  let added = 0;
  let updated = 0;
  for (const row of batch) {
    if (!row || Array.isArray(row) || typeof row !== 'object') throw new Error('Каждая запись должна быть объектом');
    const id = recordId(row, key);
    const old = records.get(id);
    if (!old) added++;
    const next = { ...old, ...row };
    if (old && JSON.stringify(old) !== JSON.stringify(next)) updated++;
    records.set(id, next);
  }
  return { rows: [...records.values()], added, updated };
}

function evaluateRecords(rows, criterion) {
  const { key, required, target, tolerance, quantity } = criterion;
  const ids = new Set();
  let complete = 0;
  for (const row of rows) {
    const id = recordId(row, key);
    if (ids.has(id)) throw new Error('В таблице есть повторяющиеся ключи');
    ids.add(id);
    if (required.every((field) => Object.hasOwn(row, field) && row[field] != null &&
      (typeof row[field] !== 'string' || row[field].trim()))) complete++;
  }
  const minimum = quantity === 'approximate' ? target - tolerance : target;
  const maximum = quantity === 'exact' ? target : quantity === 'approximate' ? target + tolerance : null;
  const missing = Math.max(0, minimum - complete);
  const ok = complete === rows.length && !missing && (maximum === null || complete <= maximum);
  return { ok, total: rows.length, complete, missing, incomplete: rows.length - complete, minimum, maximum };
}

module.exports = { parseRecords, mergeRecords, evaluateRecords };
