'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createApprovalQueue } = require('../main/approval');
const { createWorkspace } = require('../main/workspace');
const { createRegistry } = require('../core/tools/registry');
const { createAgent } = require('../core/agent');

function windowFixture({ hidden = false, minimized = false } = {}) {
  return Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isVisible: () => !hidden, isMinimized: () => minimized,
  });
}

test('native approval serializes calls, supports minimize and re-resolves the parent for a queued request', async () => {
  let owner = windowFixture({ hidden: true, minimized: true });
  const original = owner;
  const opened = [];
  const confirm = createApprovalQueue(() => owner, {
    showMessageBox(parent, options) {
      return new Promise((resolve) => {
        opened.push({ parent, resolve, options });
        options.signal.addEventListener('abort', () => resolve({ response: 1 }), { once: true });
      });
    },
  });
  const first = confirm({ message: 'first' });
  const canceled = new AbortController();
  const second = confirm({ message: 'never opened' }, canceled.signal);
  const third = confirm({ message: 'third' });
  await Promise.resolve();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].parent, original);
  canceled.abort();
  assert.equal((await second).code, 'ABORTED');
  owner = windowFixture();
  original.emit('closed');
  assert.equal((await first).code, 'APPROVAL_UNAVAILABLE');
  await new Promise(setImmediate);
  assert.equal(opened.length, 2);
  assert.equal(opened[1].parent, owner);
  opened[1].resolve({ response: 1 });
  assert.equal((await third).response, 1);
  assert.equal(original.listenerCount('closed') + owner.listenerCount('closed'), 0);
});

test('native failure, tray hide, stale consent and abort never grant access', async () => {
  const hidden = windowFixture({ hidden: true });
  assert.equal((await createApprovalQueue(() => hidden, {})({})).code, 'APPROVAL_UNAVAILABLE');
  let owner = windowFixture();
  const failed = createApprovalQueue(() => owner, { showMessageBox() { throw new Error('native dialog failed'); } });
  assert.equal((await failed({})).code, 'APPROVAL_UNAVAILABLE');
  const confirm = createApprovalQueue(() => owner, {
    async showMessageBox(parent, { message, signal }) {
      if (message === 'stale') owner = windowFixture();
      if (message === 'hidden') parent.emit('hide');
      if (message === 'abort') {
        controller.abort();
        assert.equal(signal.aborted, true);
      }
      return { response: 1 };
    },
  });
  const controller = new AbortController();
  assert.equal((await confirm({ message: 'stale' })).code, 'APPROVAL_UNAVAILABLE');
  assert.equal((await confirm({ message: 'hidden' })).code, 'APPROVAL_UNAVAILABLE');
  assert.equal((await confirm({ message: 'abort' }, controller.signal)).code, 'ABORTED');
});

test('approval refusal gives the agent a fallback and saves complete history when it cannot proceed', async () => {
  let executions = 0;
  let edits = 0;
  const registry = createRegistry()
    .register({ name: 'terminal.run', run() { executions++; } })
    .register({ name: 'fs.edit', run() { edits++; } });
  const workspace = createWorkspace({ emit() {}, getWindow: () => undefined, getRegistry: () => registry,
    policyPath: __filename + '.missing' });
  const scope = { id: 'test', permissions: () => ['edit'], run: (call) => call() };
  const signal = new AbortController().signal;
  const toolCall = (name, args, id) => ({ toolCalls: [{ id, name, arguments: args }] });
  for (const canEdit of [true, false]) {
    const turn = workspace.turn(1);
    let requests = 0;
    const checkpoints = [];
    const agent = createAgent({
      tools: turn.tools(registry, signal, scope, true), signal,
      onCheckpoint: (messages) => checkpoints.push(structuredClone(messages)),
      llm: { async chatComplete(messages) {
        requests++;
        if (requests === 1) return toolCall('terminal.run', { cmd: 'python.exe -c "..."' }, 'first');
        if (requests === 2) {
          assert.equal(JSON.parse(messages.at(-1).content).code, 'APPROVAL_UNAVAILABLE');
          if (canEdit) return toolCall('fs.edit', { path: 'example.py' }, 'alternative');
          return toolCall('terminal.run', { cmd: 'python.exe -c "..."' }, 'again');
        }
        return { content: 'Готово' };
      } },
    });
    const result = await agent.run({ prompt: 'Измени файл' });
    assert.equal(result.reason, canEdit ? 'done' : 'approval-required');
    if (!canEdit) {
      assert.equal(result.history.at(-1).tool_call_id, 'again');
      assert.equal(checkpoints.at(-1).at(-1).tool_call_id, 'again');
    }
  }
  assert.equal(executions, 0);
  assert.equal(edits, 1);
});

test('APPROVAL_REQUIRED не повторяет отклонённую операцию в том же ходе', async()=>{
  const {createAgent}=require('../core/agent');
  let calls=0,turn=0;
  const agent=createAgent({
    tools:{openai:()=>[{function:{name:'document.create'}}],async call(){
      calls++;
      return {ok:false,code:'APPROVAL_REQUIRED',error:'Требуется разрешение'};
    }},
    llm:{async chatComplete(messages,opts){
      if(turn) assert.equal(opts.tools.length,0);
      return {toolCalls:[{id:'call'+(++turn),name:'document.create',arguments:{path:'report'}}]};
    }},
  });
  const result=await agent.run({prompt:'Подготовь документ'});
  assert.equal(result.reason,'approval-required');
  assert.equal(result.blocker.tool,'document.create');
  assert.equal(calls,1);
});
