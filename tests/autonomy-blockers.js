'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAgent } = require('../core/agent');
const { createOrchestrator, settings } = require('../core/orchestrator');
const { blocker } = require('../core/task-blockers');
const { createStore } = require('../core/db');

test('terminal refusals with varied commands share a semantic limit even with loop guard disabled', async () => {
  let generations = 0;
  let calls = 0;
  const details = blocker('terminal', 'Только разрешённая операция', { permission: 'terminal' });
  const ai = createAgent({
    generation: { repeatedActions: false },
    tools: { openai: () => [], async call() {
      calls++;
      return { ok: false, code: calls === 1 ? 'APPROVAL_REQUIRED' : 'TERMINAL_SCOPE', error: details.reason, blocker: details };
    } },
    llm: { async chatComplete() {
      generations++;
      return { toolCalls: [{ id: 'tool-' + generations, name: 'terminal.run', arguments: { cmd: 'variant ' + generations } }] };
    } },
    limits: { maxAgentSteps: 30, maxToolResultChars: 2000 },
  });
  const result = await ai.run({ prompt: 'Собери APK' });
  assert.equal(result.reason, 'approval-required');
  assert.equal(result.blocker.permission, 'terminal');
  assert.equal(generations, 2);
  assert.equal(calls, 2);
  assert.equal(result.history.filter(({ role }) => role === 'tool').length, 2);
});

test('varying image hashes and swapping between build and readiness do not bypass the refusal limit', async () => {
  let generations = 0;
  const agent = createAgent({
    tools: { openai: () => [], async call(name, args) {
      const problem = blocker('missingImage', 'Образ отсутствует', { component: args.image });
      return name === 'android.readiness' ? { ok: true, result: { ready: false, blocker: problem } } :
        { ok: false, code: problem.code, error: problem.reason, blocker: problem };
    } },
    llm: { async chatComplete() {
      const n = ++generations;
      return { toolCalls: [{ id: 'tool-' + n, name: n === 1 ? 'android.gradle' : 'android.readiness',
        arguments: { image: 'sha256:' + String(n).repeat(64) } }] };
    } },
    limits: { maxAgentSteps: 30, maxToolResultChars: 2000 },
  });
  const result = await agent.run({ prompt: 'Собери APK Android' });
  assert.equal(generations, 2);
  assert.equal(result.blocker.code, 'DOCKER_IMAGE_MISSING');
});

test('readiness blocks a stage without a model call and later resumes without rerunning independent work', async () => {
  const store = createStore(':memory:');
  const convId = store.createConversation();
  const calls = [];
  let ready = false;
  function task(id, dependencies = []) {
    const file = id + '.txt';
    return { id, title: id, goal: id, priority: 3, model: 'local', dependencies, files: [file],
      artifacts: [file], criteria: [{ type: 'changed', path: file }] };
  }
  const plan = { tasks: [task('build'), task('report', ['build']), task('independent')] };
  const orchestration = createOrchestrator({
    store, plan: () => plan, baseline: () => ({}), revalidate() {}, verify: () => ({ checks: [] }),
    prepare: (_run, step) => step.id === 'build' && !ready ? blocker('docker', 'Движок не готов', { component: 'Docker Engine' }) : null,
    execute(_run, step) { calls.push(step.id); return {}; },
  });
  try {
    await orchestration.start({ convId, goal: 'Собери проект', config: settings({ mode: 'autonomous' }), providers: [] });
    const first = await orchestration.resume(convId);
    assert.deepEqual(calls, ['independent']);
    assert.equal(first.tasks[0].attempts, 0);
    assert.equal(store.getOrchestration(convId).tasks[0].blocker.code, 'DOCKER_UNAVAILABLE');
    ready = true;
    const second = await orchestration.recheck(convId);
    assert.equal(second.tasks[0].status, 'pending');
    const result = await orchestration.resume(convId);
    assert.equal(result.status, 'done');
    assert.deepEqual(calls, ['independent', 'build', 'report']);
  } finally { store.close(); }
});
