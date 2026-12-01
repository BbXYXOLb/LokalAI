'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const config = require('../core/config');
const { report } = require('../core/orchestrator-diagnostics');
const { createOrchestrator, settings } = require('../core/orchestrator');
const log = require('../main/diagnostic-log');

test('диагностика сохраняет тип, HTTP и стек, исключая тело ответа, токены и абсолютные пути', () => {
  const err = Object.assign(new SyntaxError('HTTP 503 Bearer SECRET password=another-secret'), { code: 'INVALID_PLAN' });
  err.stack = err.message + '\n    at decode (D:\\Personal\\Secret\\work\\core\\orchestrator.js:21:3)';
  const result = report(err, 'external-planner', { convId: 7 });
  assert.equal(result.exception, 'SyntaxError');
  assert.equal(result.httpStatus, 503);
  assert.equal(result.convId, 7);
  assert.match(result.stack, /core\/orchestrator\.js:21:3/);
  assert.doesNotMatch(JSON.stringify(result), /SECRET|another-secret|Personal/);
});

test('ошибка первой записи SQLite освобождает активный запуск для повторной попытки', async () => {
  const cfg = settings();
  let fail = true;
  let saved;
  const store = {
    getOrchestration: () => saved,
    saveOrchestration(run) {
      if (fail) throw Object.assign(new Error('database busy'), { code: 'SQLITE_BUSY' });
      saved = structuredClone(run);
    },
  };
  const orchestration = createOrchestrator({ store, plan: () => ({ tasks: [{ id: 'one', title: 'Старт', goal: 'Записать',
    model: 'local', priority: 1, dependencies: [], files: ['a.txt'], artifacts: ['a.txt'],
    criteria: [{ type: 'changed', path: 'a.txt' }] }] }) });
  const input = { convId: 1, goal: 'Сохрани этот запрос', config: cfg, providers: [] };
  await assert.rejects(orchestration.start(input), { code: 'SQLITE_BUSY' });
  fail = false;
  const result = await orchestration.start(input);
  assert.equal(result.goal, input.goal);
  assert.equal(result.tasks.length, 1);
});

test('центральный журнал вращается и управляет уровнем DEBUG', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lokalai-diagnostic-log-'));
  const cfg = config.getConfig();
  const previous = cfg.paths.dataDir;
  const diagnostics = cfg.diagnostics;
  cfg.paths.dataDir = dir;
  try {
    cfg.diagnostics = { verbose: false };
    log.write('DEBUG', { component: 'Test' });
    assert.equal(fs.existsSync(log.directory()), false);
    fs.mkdirSync(log.directory());
    const file = path.join(log.directory(), 'lokalai.log');
    fs.writeFileSync(file, 'x'.repeat(1024 * 1024));
    log.write('WARN', report(new Error('HTTP 429'), 'external-planner'));
    assert.equal(fs.statSync(file + '.1').size, 1024 * 1024);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).httpStatus, 429);
    cfg.diagnostics.verbose = true;
    log.write('DEBUG', { component: 'Test' });
    assert.match(fs.readFileSync(file, 'utf8'), /"level":"DEBUG"/);
  } finally { cfg.paths.dataDir = previous; cfg.diagnostics = diagnostics; fs.rmSync(dir, { recursive: true, force: true }); }
});
