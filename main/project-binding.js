'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { relative } = require('../core/orchestrator');

// New work gets a private child. Never grant terminal, Git or sharing on creation.
function newProject(manager, convId, sandbox) {
  if (manager.chat(convId).active) throw new Error('В чате уже выбрана рабочая папка');
  manager.protect(sandbox, 'create');
  const root = fs.mkdtempSync(path.join(sandbox, 'project-'));
  const id = manager.add(root);
  manager.set(id, { read: true, list: true, create: true, edit: true });
  manager.bind(convId, id);
  return id;
}

// Upgrade a legacy plan only when every declared file belongs to one child.
// Keep data, IDs, budgets and previous observations in place.
function legacyFolder(run, sandbox) {
  if (!run || run.workspaceId || run.workspaceKind !== 'sandbox' || run.root !== sandbox ||
      !['blocked', 'paused', 'done'].includes(run.status)) return;
  const files = [...run.tasks.flatMap(t => t.files), ...(run.specification?.artifacts || [])];
  const folder = files[0]?.split('/')[0];
  if (!folder || !files.every(f => relative(f) && f.startsWith(folder + '/'))) return;
  const root = path.join(sandbox, folder);
  if (fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory() && !path.relative(root, fs.realpathSync.native(root))) return root;
}

function bindLegacy(manager, store, run, sandbox, expected) {
  const root = legacyFolder(run, sandbox);
  const active = manager.chat(run.convId).active;
  if (!root || root !== expected || (active && manager.scope(active).root !== root)) throw new Error('Проверьте папку сохранённого плана');
  const prefix = path.basename(root) + '/';
  const local = file => {
    if (!relative(file) || !file.startsWith(prefix)) throw new Error('Файл за пределами проекта');
    return file.slice(prefix.length);
  };
  const migrated = structuredClone(run);
  for (const task of migrated.tasks) {
    for (const key of ['files', 'artifacts']) task[key] = task[key].map(local);
    for (const item of [...task.criteria, ...task.contracts || [], ...task.result?.checks || []]) {
      if (item.path) item.path = local(item.path);
    }
    if (task.baseline) task.baseline = Object.fromEntries(Object.entries(task.baseline).map(([f,h]) => [local(f),h]));
    if (task.result?.changedFiles) task.result.changedFiles = task.result.changedFiles.map(local);
    for (const item of task.checkpoint || []) if (item.path?.startsWith(prefix)) item.path = local(item.path);
    if (task.recordMetrics) task.recordMetrics = Object.fromEntries(Object.entries(task.recordMetrics).map(([f,v]) => [local(f),v]));
  }
  for (const key of ['artifacts', 'buildOutputs']) migrated.specification[key] = migrated.specification[key].map(local);
  migrated.root = root;
  migrated.workspaceId = manager.add(root);
  manager.scope(migrated.workspaceId).check('.', 'list');
  migrated.previousRoot = sandbox;
  migrated.status = 'paused';
  delete migrated.integration;
  manager.bind(run.convId, migrated.workspaceId);
  try { if (store.commitRuntime) store.commitRuntime(migrated); else store.saveOrchestration(migrated); }
  catch (error) { manager.bind(run.convId, active || null); throw error; }
}
module.exports = { newProject, legacyFolder, bindLegacy };
