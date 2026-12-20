'use strict';

// Parse exactly one envelope. Never fish a valid nested task out of broken JSON.
function parseModelJson(input) {
  if (typeof input !== 'string') return input;
  const text = input.trim();
  try {
    const value = JSON.parse(text);
    return typeof value==='string' ? objectResponse(value) ?? value : value; } catch { /* tolerate prose outside one value */ }
  const start = text.search(/[{[]/);
  const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
  const fragment = start < 0 ? text : text.slice(start, end >= start ? end + 1 : undefined);
  try {
    if (start >= 0 && (/[}\]]/.test(text.slice(0,start)) || /[{[]/.test(text.slice(end+1)))) throw new SyntaxError();
    return JSON.parse(fragment);
  } catch (error) {
    const offset = Number(/position (\d+)/.exec(error.message)?.[1] ?? fragment.length);
    const lines = text.slice(0, Math.max(start,0) + offset).split('\n');
    const reason = /end of JSON|unterminated/i.test(error.message) ? 'незавершённое значение' :
      /after JSON/i.test(error.message) ? 'лишние данные или несколько ответов' :
      /property name/i.test(error.message) ? 'ожидается имя поля в двойных кавычках' : 'ожидается одно корректное значение JSON';
    throw Object.assign(new SyntaxError('JSON, строка ' + lines.length + ', позиция ' + (lines.at(-1).length + 1) + ' — ' + reason),
      { field: 'JSON', kind: 'syntax', expected: 'один полный JSON-объект' });
  }
}

// A token limit can coincide with the last byte of a complete response.
// Never salvage a prefix, a partial fence or an object embedded in prose.
function completeEnvelope(input) {
  if (typeof input!=='string') return objectResponse(input);
  const text = input.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*)\r?\n[ \t]*```$/i.exec(text);
  try {
    const value = JSON.parse(fenced ? fenced[1] : text);
    if (value && typeof value === 'object') return value;
  } catch { /* incomplete generation */ }
}

// Only complete JSON is eligible for execution, including a complete fenced value.
// Never extract a command from a sentence or a damaged batch.
function objectResponse(value, diagnostic) {
  for (let depth=0; depth<2 && typeof value==='string'; depth++) {
    const text = value.trim();
    const fence = /^```(?:json)?[ \t]*\r?\n([\s\S]*)\r?\n[ \t]*```$/i.exec(text);
    try { value = JSON.parse(fence ? fence[1] : text); }
    catch (error) {
      // JSON.parse messages can include user input. Keep only the offset and error class.
      if (diagnostic) {
        const offset = /at position (\d+)/.exec(error.message);
        if (offset) diagnostic.position = Number(offset[1]);
        diagnostic.json = /unexpected end|unterminated/i.test(error.message) || diagnostic.position === text.length
          ? 'unexpected-end' : 'syntax';
      }
      return null;
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (diagnostic) diagnostic.json = 'not-object';
  return null;
}

function unwrap(value,key) {
  return value && typeof value==='object' && Object.keys(value).length===1 &&
    Object.hasOwn(value,key) && typeof value[key]==='string' ? value[key] : value;
}

function arrayOf(value) {
  return typeof value==='string' && value.trim() ? [value] : value;
}

// Keep the first error compatible with stored diagnostics. Collect independent
// violations before rejecting. Temporary values never leave a failed validation.
function validation() {
  const errors = [];
  function add(error) { errors.push(error); }
  function check(fn, fallback) {
    try { return fn(); }
    catch (error) {
      if (!error.field || !error.kind) throw error;
      add(error);
      return fallback;
    }
  }
  function finish() {
    if (!errors.length) return;
    const issues = errors.map(({field,kind,message,expected,preserveChecks}) =>
      ({field,kind,expected:expected || message,preserveChecks}));
    throw Object.assign(errors[0],{issues});
  }
  return {add,check,finish};
}

const adviceFields = ['finding','nextStep'];
const adviceFormat = JSON.stringify(Object.fromEntries(adviceFields.map(k=>[k,'...'])));
function readAdvice(raw) {
  const value = objectResponse(raw);
  const errors = validation();
  for (const field of adviceFields) {
    if (typeof value?.[field]!=='string' || !value[field].trim() || value[field].length>600) {
      errors.add(Object.assign(new Error(field+' — непустая строка до 600 символов'),{field,kind:'schema'}));
    }
  }
  errors.finish();
  return {finding:value.finding,nextStep:value.nextStep};
}

module.exports = {readAdvice, adviceFormat, parseModelJson, completeEnvelope, objectResponse, arrayOf, unwrap, validation};
