'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { progressSnapshot } = require('../core/task-progress');
const { settings, validatePlan, createOrchestrator } = require('../core/orchestrator');

function stage(id, overrides = {}) {
  const path = id + '.txt';
  return { id, title: id, goal: id, model: 'local', priority: 3, weight: 1, dependencies: [],
    files: [path], artifacts: [path], criteria: [{ type: 'changed', path }], ...overrides };
}

test('weighted evidence, blocked integration and legacy plans', () => {
  const first = stage('first', { status: 'done' });
  const second = stage('second', { weight: 3, status: 'verifying', attempts: 2,
    criteria: [{ type: 'changed', path: 'second.txt' }, { type: 'test' }],
    verifiedChecks: [0] });
  const run = { status: 'running', tasks: [first, second] };
  assert.equal(progressSnapshot(run).percent, 62);
  assert.equal(progressSnapshot(run).retries, 1);
  second.status = 'done';
  for (const status of ['running', 'paused', 'blocked', 'cancelled']) {
    run.status = status;
    assert.equal(progressSnapshot(run).percent, 99);
  }
  run.status = 'done';
  assert.equal(progressSnapshot(run).percent, 100);
  assert.equal(progressSnapshot({ status: 'error', tasks: [] }).percent, null);
  const legacy = stage('legacy');
  delete legacy.weight;
  assert.equal(validatePlan({ tasks: [legacy] }, settings()).tasks[0].weight, 1);
  assert.throws(() => validatePlan({ tasks: [stage('bad', { weight: 0 })] }, settings()), /Вес этапа/);
});

test('retry, replan, persisted reconstruction, approval and cancellation', async () => {
  let state;
  const store = { saveOrchestration(run) { state = JSON.stringify(run); }, getOrchestration() { return state && JSON.parse(state); } };
  const observations = [];
  const plan = { tasks: [stage('first'), stage('second', { dependencies: ['first'] })] };
  const services = {
    store, plan: () => plan, baseline: () => ({}), revalidate() {}, integrate: () => ({}),
    verify: () => ({ checks: [{ ok: true }] }),
    execute(_run, task) {
      if (task.id === 'first' && task.attempts === 1) throw new Error('Временная ошибка');
      if (task.id === 'second') throw Object.assign(new Error('Требуется разрешение'), { code: 'APPROVAL_REQUIRED' });
      return {};
    },
    changed() { observations.push(progressSnapshot(store.getOrchestration())); },
  };
  const convId = 'progress';
  const engine = createOrchestrator(services);
  await engine.start({ convId, goal: 'Проект', config: settings({ attempts: 2 }), providers: [] });
  await engine.resume(convId);
  assert.ok(observations.some(({ stages }) => stages.some(({ status }) => status === 'retrying')));
  const reopened = createOrchestrator(services);
  let snapshot = progressSnapshot(reopened.get(convId));
  assert.equal(snapshot.percent, 50);
  assert.equal(snapshot.stages[1].status, 'approval');
  assert.deepEqual(snapshot.errors.map(item => item.error), ['Временная ошибка']);
  reopened.edit(convId, { tasks: [...plan.tasks, stage('third', { weight: 2 })] });
  snapshot = progressSnapshot(reopened.get(convId));
  assert.equal(snapshot.percent, 25);
  assert.match(snapshot.revision, /пересчитан/);
  reopened.modify(convId, null, 'cancel-project');
  snapshot = progressSnapshot(reopened.get(convId));
  assert.equal(snapshot.status, 'cancelled');
  assert.equal(snapshot.percent, 25);
});

test('parallel stages retain separate activity and interrupted work resumes paused', async () => {
  const advisory = (id) => stage(id, { model: 'deepseek', files: [], artifacts: [], criteria: [{ type: 'advice' }] });
  let state;
  const store = { saveOrchestration(run) { state = JSON.stringify(run); }, getOrchestration() { return state && JSON.parse(state); } };
  const wait = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let active = 0;
  const services = {
    store, plan: () => ({ tasks: [advisory('a'), advisory('b')] }),
    baseline: () => ({}), revalidate() {}, verify: () => ({}),
    async execute(_run, task, _input, _signal, save) {
      task.activity = { kind: 'external', name: task.id, at: Date.now() };
      save();
      if (++active === 2) entered.resolve();
      await wait.promise;
      return {};
    },
  };
  const engine = createOrchestrator(services);
  const convId = 'parallel';
  await engine.start({ convId, goal: 'Проект', config: settings({ parallel: 2 }), providers: ['deepseek'] });
  const running = engine.resume(convId);
  try {
    await entered.promise;
    const live = progressSnapshot(engine.get(convId));
    assert.deepEqual(live.stages.map((item) => item.activity.name), ['a', 'b']);
    const restart = createOrchestrator(services);
    const paused = progressSnapshot(restart.get(convId));
    assert.equal(paused.status, 'paused');
    assert.deepEqual(paused.stages.map((item) => item.status), ['paused', 'paused']);
  } finally {
    wait.resolve();
    await running;
  }
});

test('fallback owns the submission through 67 calls, approval, tool refusal and restart', async () => {
  const { agentObserver } = require('../main/project-orchestration');
  let state;
  const store = { saveOrchestration(run) { state = JSON.stringify(run); }, getOrchestration() { return JSON.parse(state); } };
  const id = 'failed-plan';
  const chat = 'current';
  store.saveOrchestration({ convId: chat, id, goal: 'Разработка', tasks: [], config: { mode: 'auto' },
    diagnostic: { message: 'invalid' }, errors: ['invalid'], status: 'error', specification: { stages: ['A', 'B'] } });
  const engine = createOrchestrator({ store });
  let interrupted;
  await engine.agentTurn(chat, id, async (run, save) => {
    const observe = agentObserver(run, save);
    const progress = () => progressSnapshot(engine.current(chat));
    for (let i = 0; i < 67; i++) observe('model', { state: 'running' });
    observe('tool', { id: 1, name: 'terminal.run', state: 'running' });
    observe('tool', { id: 1, name: 'terminal.run', state: 'approval' });
    assert.equal(progress().waiting, true);
    interrupted = state;
    await assert.rejects(engine.agentTurn(chat, null, () => {}), /уже выполняется/);
    observe('tool', { id: 1, name: 'terminal.run', state: 'executing' });
    assert.equal(progress().waiting, false);
    observe('tool', { id: 1, name: 'terminal.run', state: 'error' });
    assert.equal(progress().steps, 67);
    assert.equal(progress().status, 'running');
    assert.equal(progress().percent, null);
    assert.deepEqual(progress().errors, []);
    return { resumable: true };
  });
  assert.equal(engine.get(chat).status, 'paused');
  state = interrupted;
  const restart = createOrchestrator({ store });
  assert.equal(restart.get(chat).status, 'paused');
  assert.equal(progressSnapshot(restart.current(chat)).waiting, false);
  await assert.rejects(restart.agentTurn(chat, 'other', () => {}), /изменилось/);
  await restart.agentTurn(chat, id, async () => ({ ok: true }));
  assert.equal(restart.get(chat).status, 'answered');
  assert.equal(restart.get(chat).telemetry.steps, 67);
  assert.equal(restart.get(chat).planningDiagnostic.message, 'invalid');
});

test('partial progress checks real output and revokes evidence on rewrite', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { refreshEvidence } = require('../main/project-orchestration');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'evidence-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scope = { root, check: file => path.resolve(root, file) };
  const task = stage('a', { baseline: {}, status: 'running', criteria: [
    { type: 'json', path: 'a.txt' }, { type: 'test' },
  ] });
  const run = { status: 'running', tasks: [task], telemetry: { steps: 67 } };
  for (const [content, expected] of [['{', 0], ['{}', 50], ['{', 0]]) {
    fs.writeFileSync(scope.check('a.txt'), content);
    refreshEvidence(scope, task, 'a.txt');
    assert.equal(progressSnapshot(run).percent, expected);
  }
});
