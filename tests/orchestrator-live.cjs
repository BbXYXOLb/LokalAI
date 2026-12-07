'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { realpathSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const configuration = require('../core/config');
const { chatStream } = require('../core/llm');
const { createStore } = require('../core/db');
const { settings } = require('../core/orchestrator');
const { createWorkspacePermissions } = require('../core/workspace-permissions');
const { createProjectOrchestration } = require('../main/project-orchestration');

async function main() {
  const cfg = configuration.getConfig();
  const url = new URL(process.env.LOKALAI_LIVE_URL || 'http://127.0.0.1:' + cfg.engine.port);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Для живой проверки укажите loopback URL llama-server');
  }
  const key = process.env.LOKALAI_LIVE_API_KEY ?? cfg.engine.apiKey;
  const headers = key ? { Authorization: 'Bearer ' + key } : {};
  async function get(route) {
    const reply = await fetch(new URL(route, url), { headers, signal: AbortSignal.timeout(6000), redirect: 'error' });
    if (!reply.ok) throw new Error(route + ': HTTP ' + reply.status);
    return reply.json();
  }
  await get('/health');
  const models = await get('/v1/models');
  const model = process.env.LOKALAI_LIVE_MODEL || models.data?.[0]?.id;
  assert.ok(model && models.data.some(({ id }) => id === model), 'Модель должна быть доступна на сервере');
  const props = await get('/props');
  const nativeBudget = Object.hasOwn(props.default_generation_settings || {}, 'reasoning_budget_tokens');
  const context = props.default_generation_settings?.n_ctx;
  cfg.engine = { ...cfg.engine, host: url.hostname, port: Number(url.port || 80), backend: 'llama',
    apiKey: key, modelId: model, ...(Number.isInteger(context) ? { contextSize: context } : {}) };
  const temp = await fs.mkdtemp(path.join(realpathSync.native(os.tmpdir()), 'lokalai-live-'));
  const root = path.join(temp, 'Демонстрационный проект');
  await fs.mkdir(path.join(root, 'backend'), { recursive: true });
  await fs.writeFile(path.join(root, 'PROJECT_MAP.md'), 'Идентификатор проверки: lecture-audit-6217\n');
  await fs.writeFile(path.join(root, 'backend', 'pipeline.py'), 'AUDIT_ID = "lecture-audit-6217"\n');
  const store = createStore(path.join(temp, 'stability.sqlite'));
  const permissions = createWorkspacePermissions(path.join(temp, 'permissions.json'));
  try {
    const convId = store.createConversation('Autonomous stability smoke');
    const workspaceId = permissions.add(root);
    permissions.set(workspaceId, { read: true, list: true, create: true, edit: true });
    permissions.bind(convId, workspaceId);
    const signal = AbortSignal.timeout(240000);
    const service = createProjectOrchestration({
      store, workspacePermissions: permissions, providers: () => ({}), context: () => context,
      reasoningSupport: () => nativeBudget, tools: (_, registry) => registry,
      model: { local: (messages, options) => chatStream(messages, { ...options, timeoutMs: 90000 }) },
    });
    const run = await service.start({ convId, workspaceId, root, providers: [], signal,
      goal: 'Выполни ровно два зависимых этапа. Сначала найди идентификатор аудита в PROJECT_MAP.md и backend/pipeline.py, запиши оба пути и идентификатор в audit.txt. Затем по audit.txt создай report.json с ключом auditId. В каждом этапе укажи критерий changed для его артефакта, во втором также json.',
      config: settings({ maxTasks: 2, attempts: 2, noProgress: 4, context: 12000 }),
    });
    assert.equal(run.tasks.length, 2, 'Планировщик должен сформировать два этапа');
    const result = await service.resume(convId, signal);
    const state = result.tasks.map(({ id, status, attempts }) => ({ id, status, attempts }));
    console.log(JSON.stringify({ state, context, nativeReasoningBudget: nativeBudget, tokens: result.localTokens }));
    assert.equal(result.status, 'done', 'Оба этапа должны пройти проверку оркестратора');
    const audit = await fs.readFile(path.join(root, 'audit.txt'), 'utf8');
    assert.match(audit, /PROJECT_MAP\.md/);
    assert.match(audit, /pipeline\.py/);
    assert.equal(JSON.parse(await fs.readFile(path.join(root, 'report.json'), 'utf8')).auditId, 'lecture-audit-6217');
    console.log('LIVE ORCHESTRATOR PASS');
  } finally {
    store.close();
    if (process.env.LOKALAI_KEEP_SMOKE === '1') console.log('Сценарий сохранён в ' + temp);
    else await fs.rm(temp, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error('LIVE ORCHESTRATOR FAIL: ' + error.message + (error.cause?.code ? ' (' + error.cause.code + ')' : ''));
  process.exitCode = 1;
});
