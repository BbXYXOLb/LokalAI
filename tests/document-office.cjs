'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createDocumentTools } = require('../core/tools/documents');

async function tools(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lokalai-document-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const registry = createDocumentTools({ sandboxRoot: root });
  return (name, args) => registry.find((tool) => tool.name === 'document.' + name).run(args);
}

test('DOCX round-trips Unicode text, literal edits, pagination and no overwrite', async (t) => {
  const call = await tools(t);
  await call('create', { output: 'original.docx', text: 'Здравствуйте, мир!\nВторая строка.' });
  await assert.rejects(call('create', { output: 'original.docx', text: 'Ошибка' }), /EEXIST/);
  const part = await call('read', { input: 'original.docx', limit: 5 });
  assert.deepEqual([part.content, part.next], ['Здрав', 5]);
  const change = await call('replace', { input: 'original.docx', output: 'revised.docx', find: 'мир', replacement: 'LokalAI' });
  assert.equal(change.replacements, 1);
  assert.match((await call('read', { input: 'revised.docx' })).content, /Здравствуйте, LokalAI/);
  assert.match((await call('read', { input: 'original.docx' })).content, /Здравствуйте, мир/);
});

test('PPTX and legacy PPT convert, retain multiple slides and support text replacement', async (t) => {
  const call = await tools(t);
  await call('create', { output: 'original.pptx', slides: [{ title: 'Первый', text: 'Plan' }, { title: 'Второй', text: 'Results' }] });
  await call('convert', { input: 'original.pptx', output: 'legacy.ppt' });
  const old = (await call('read', { input: 'legacy.ppt' })).content;
  assert.match(old, /Первый[\s\S]+Plan[\s\S]+Второй[\s\S]+Results/);
  await call('replace', { input: 'legacy.ppt', output: 'new.pptx', find: 'Results', replacement: 'Ready' });
  assert.match((await call('read', { input: 'new.pptx' })).content, /Ready/);
});

test('XLSX and ODS retain sheet names, text and numbers', async (t) => {
  const call = await tools(t);
  await call('create', { output: 'plan.xlsx', sheets: [{ name: 'План', rows: [['Поставка', 42]] }] });
  await call('convert', { input: 'plan.xlsx', output: 'plan.ods' });
  assert.match((await call('read', { input: 'plan.ods' })).content, /\[Лист: План\]\nПоставка\t42/);
});

test('PDF creation, text layer editing, page assembly and OCR', async (t) => {
  const call = await tools(t);
  await call('create', { output: 'original.pdf', text: 'EDITABLE DOCUMENT REPORT' });
  assert.match((await call('read', { input: 'original.pdf', firstPage: 1, lastPage: 1 })).content, /EDITABLE DOCUMENT REPORT/);
  assert.match((await call('ocr', { input: 'original.pdf', page: 1 })).content, /EDITABLE DOCUMENT REPORT/);
  const result = await call('replace', { input: 'original.pdf', output: 'changed.pdf', find: 'EDITABLE', replacement: 'REVISED' });
  assert.equal(result.replacements, 1);
  const updated = (await call('read', { input: 'changed.pdf' })).content;
  assert.match(updated, /REVISED\s+DOCUMENT REPORT/);
  assert.doesNotMatch(updated, /EDITABLE/);
  await call('pdf_pages', { inputs: [{ input: 'changed.pdf' }, { input: 'original.pdf' }], output: 'merged.pdf' });
  assert.match((await call('read', { input: 'merged.pdf', firstPage: 2, lastPage: 2 })).content, /EDITABLE DOCUMENT REPORT/);
  await assert.rejects(call('pdf_pages', { inputs: [{ input: 'merged.pdf', last: 10 }], output: 'invalid.pdf' }), /диапазон/);
});
