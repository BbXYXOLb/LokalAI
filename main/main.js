'use strict';
// Electron main process: окно, трей, IPC к модулям core/.
// Smoke-тест: electron . --smoke-test  (сам завершается, печатает SMOKE OK / SMOKE FAIL)
const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, dialog, shell, nativeTheme, globalShortcut } = require('electron');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const config = require('../core/config');
const { migrate, windowSettings, windowDefaults, catalog } = require('../core/settings-center');
const voiceService = require('./voice');
const intent = require('../core/intent');
const { newProject, legacyFolder, bindLegacy } = require('./project-binding');
const { specification, settings: orchestrationSettings, projectBudget, chatIntent, requestRoute, projectIntent, shouldPlan } = require('../core/orchestrator');
const { projectCatalog, agentObserver, createProjectOrchestration, sandboxRoot, access: projectAccess, discover: discoverAndroid } = require('./project-orchestration');
const engine = require('../core/engine');
const profileStore = require('../core/engine-profile-store');
const { validate: validateEngineProfile } = require('../core/engine-profiles');
const engineCredentials = require('../core/engine-credentials');
const engineHttp = require('../core/engine-http');
let enginePhase = null;
const sup = require('../core/supervisor');
const llm = require('../core/llm');
const ollama = require('../core/ollama');
const generation = require('../core/generation');
const { retrySampling, badToolBatch } = require('../core/generation-loop');
const modelNetwork = require('../core/model-network');
const { textError, ipcError, providerContext } = require('../core/input-budget');
const { createDelegation, route } = require('../core/provider-delegation');
const remoteControl = require('../core/remote-control');
const { catalog: toolCatalog } = require('../core/tools/contracts');
const { createRegistry } = require('../core/tools/registry');
const monitor = require('../core/monitor');
const { progressSnapshot } = require('../core/task-progress');
const db = require('../core/db');
const compress = require('../core/compress');
const loopguard = require('../core/loop-guard');
const toolsIndex = require('../core/tools/index');
const { inputFormats, maxInput } = require('../core/tools/documents');
const { randomUUID } = require('node:crypto');
const agentMod = require('../core/agent');
const { createWorkspacePermissions } = require('../core/workspace-permissions');
const diagnosticLog = require('./diagnostic-log');
const { report: diagnosticReport } = require('../core/orchestrator-diagnostics');
let projectPermissions;
try { projectPermissions = createWorkspacePermissions(path.join(config.ROOT, 'data', 'workspace-permissions.json')); }
catch (error) {
  diagnosticLog.write('ERROR', diagnosticReport(error, 'workspace'));
  projectPermissions = new Proxy({}, { get: () => () => { throw Object.assign(error, { phase: 'workspace' }); } });
}
const errorlog = require('../core/error-log');
const telegramGate = require('../telegram/gate');
const telegramSettings = require('../telegram/settings');
const { safeTools } = require('../telegram/security');
const { createWorkspace, createHostSampler, createContextProbe, attachmentPreviews, inspect, redactValue, safeHistory } = require('./workspace');

function publish(channel, payload) {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  try { win.webContents.send(channel, payload); }
  catch { diagnosticLog.write('WARN', { component: 'IPC', phase: 'event', reason: channel }); }
}
let currentSlotContext = null;
let nativeReasoningBudget = false;
let templateInfo;
function inference(effort, provider, off = false) {
  return generation.inference(effort, {
    budget:!provider && nativeReasoningBudget, template:!provider && templateInfo?.thinking,
    ollama:!provider && ollama.enabled(config.getConfig().engine),
  }, off);
}
const workspace = createWorkspace({
  emit: publish, getRegistry: () => toolRegistry, getWindow: () => win,
  getContext: () => currentSlotContext, dialog, shell, redactSecrets: (text) => delegation?.redact(text) ?? text,
  getExtraTools: () => {
    const extra = [modelNetwork.delegationTool(modelSettings), ...delegationTools('settings').tools].filter(Boolean);
    // Settings metadata only. Never register an unavailable tool for execution.
    if (!extra.some(tool => tool.name === 'delegate.ask')) {
      const why = modelSettings.role !== 'coordinator' ? 'нужна роль координатора' :
        !modelSettings.autoDelegate ? 'делегирование выключено' :
        !modelSettings.providers.length ? 'нет внешних профилей' : 'сервис делегирования недоступен';
      extra.push({name:'delegate.ask',description:'Консультация недоступна · ' + why});
    }
    const scope = currentConvId && projectPermissions.scope(projectPermissions.chat(currentConvId).active);
    if (scope) {
      const scoped = toolsIndex.buildTools(config.getConfig(), { scope });
      extra.push(...scoped.list().filter(tool => !toolRegistry?.get(tool.name)));
    }
    return extra;
  },
});

const browserSettingsFile = path.join(config.ROOT, 'data', 'browser-settings.json');
const browserDefaults = { mode: 'isolated', channel: 'chrome', port: 9222 };
let browserSettings = browserDefaults;
let browserChanging = false;

function validateBrowserSettings(input) {
  return ['isolated', 'user'].includes(input?.mode) && ['chrome', 'msedge', 'port'].includes(input.channel) &&
    Number.isInteger(input.port) && input.port >= 1024 && input.port <= 65535;
}

function loadBrowserSettings() {
  try {
    const saved = JSON.parse(fs.readFileSync(browserSettingsFile, 'utf8'));
    if (validateBrowserSettings(saved)) return { mode: saved.mode, channel: saved.channel, port: saved.port };
  } catch {
    // Use the isolated profile if no valid saved settings exist.
  }
  return browserDefaults;
}

const modelSettingsFile = path.join(config.ROOT, 'data', 'model-network.json');
let modelSettings = modelNetwork.defaultSettings;
let modelWorker;
let delegation;
let providerTest;
const delegationTools = (scope, signal, count) =>
  delegation?.turn(String(scope), signal, count) || { tools: [], count: () => 0 };
const providerState = () => ({ providers: delegation?.providers() || [], tasks: delegation?.list() || [] });
function delegationEvent(task) {
  return {
    id: task.task_id, kind: 'tool', name: 'Фоновая задача', provider: task.provider, at: task.finishedAt,
    state: task.status === 'done' ? 'done' : task.status === 'failed' ? 'error' : 'stopped',
    ms: task.durationMs, result: task.error || 'Ответ получен' + (task.tokens == null ? '' : ' · Токенов ' + task.tokens),
  };
}
function delegationHistory(convId) {
  if (!delegation || !convId || remoteConversation(convId)) return [];
  return delegation.list(String(convId)).filter((task) => task.finishedAt != null).reverse().map(delegationEvent);
}


async function confirmProvider({ provider, model, text, signal }) {
  const result = await workspace.confirm({
    type: 'warning', title: 'Передача данных внешней модели',
    message: 'Отправить этот текст провайдеру ' + provider + ' (' + model + ')?',
    detail: text.length > 12000 ? 'Объём отправляемого текста: ' + text.length + ' символов. Ниже начало текста.\n\n' + text.slice(0, 12000) : text,
    buttons: ['Отклонить', 'Отправить один раз'], defaultId: 0, cancelId: 0, noLink: true,
  }, signal);
  return result.response === 1 && !signal?.aborted;
}

function initDelegation() {
  try {
    fs.mkdirSync(path.dirname(modelSettingsFile), { recursive: true });
    delegation = createDelegation({
      file: path.join(path.dirname(modelSettingsFile), 'provider-tasks.sqlite'),
      settings: () => modelSettings, authorize: confirmProvider,
      changed(update) {
        publish('models:changed');
        if (update) publish('workspace:delegation', { convId: Number(update.scope), entry: delegationEvent(update.task) });
      },
    });
  } catch (error) {
    console.error('[lokalai] provider tasks:', error.code || error.name);
  }
}
let modelWorkerStatus = 'Выключен';

function closeModelWorker() {
  modelWorker?.close();
  modelWorker?.closeAllConnections();
  modelWorker = null;
}

async function initModelNetwork() {
  try {
    modelSettings = modelNetwork.validateSettings(JSON.parse(fs.readFileSync(modelSettingsFile, 'utf8')));
  } catch (error) {
    if (error.code !== 'ENOENT') modelWorkerStatus = 'Не удалось прочитать настройки моделей';
    return;
  }
  if (!modelSettings.listener) return;
  try {
    modelWorker = await modelNetwork.startWorker(modelSettings, (task, target, signal) =>
      telegramGate.gate(() => modelNetwork.execute(task, target, signal), { signal }));
    modelWorkerStatus = 'Принимает задачи на ' + modelSettings.listener.host + ':' + modelSettings.listener.port;
  } catch (error) {
    modelWorkerStatus = 'Не удалось запустить LAN-исполнитель. Проверьте адрес, порт и переменные TLS и токена.';
    console.error('[lokalai] LAN worker:', error.code || error.message);
  }
}

const remoteSettingsFile = path.join(config.ROOT, 'data', 'remote-control.json');
let remoteSettings = { mode: 'off' };
let remoteHost;
let remoteChanging = false;
let remoteHostStatus = '';

function closeRemoteHost() {
  remoteHost?.close();
  remoteHost?.closeAllConnections();
  remoteHost = null;
}

async function activateRemoteHost() {
  if (remoteSettings.mode !== 'host') return;
  try {
    remoteHost = await remoteControl.startHost(remoteSettings, (messages, options) =>
      telegramGate.gate(() => llm.chatStream(messages, options), { signal: options.signal }));
    remoteHostStatus = 'Хост слушает https://' + remoteSettings.host + ':' + remoteSettings.port;
  } catch (error) {
    remoteHostStatus = 'Хост не запущен. Проверьте IP, порт, токен и файлы сертификата и ключа.';
    console.error('[lokalai] Remote control:', error.code || error.message);
  }
}

async function initRemoteControl() {
  try {
    remoteSettings = remoteControl.validateSettings(JSON.parse(fs.readFileSync(remoteSettingsFile, 'utf8')));
  } catch (error) {
    if (error.code !== 'ENOENT') remoteHostStatus = 'Не удалось прочитать настройки Remote control';
  }
  await activateRemoteHost();
}

function useRemoteChat(remoteSafe) {
  return !remoteSafe && remoteSettings.mode === 'client';
}

function primaryProvider(remoteSafe) {
  return remoteSafe ? undefined : modelNetwork.provider(modelSettings, modelSettings.primary);
}

const SMOKE = process.argv.includes('--smoke-test');
const CHAT_SMOKE = process.argv.includes('--chat-smoke');
const UI_VERIFY = process.argv.includes('--ui-verify'); // полный прогон живого UI (нужен движок с моделью)
const UI_VERIFY_RESTORE = process.argv.includes('--ui-verify-restore'); // проверка восстановления после перезапуска
const AGENT_VERIFY = process.argv.includes('--agent-verify'); // live-проверка агентного пути (Phase 4)
const AGENT_VERIFY_RESTORE = process.argv.includes('--agent-verify-restore'); // проверка восстановления агентного состояния
let win = null;
let tray = null;
let currentAbort = null;
let projectOrchestration;
let runningProject;
let lastChatResult = null; // Phase 4: результат последнего chat:send (для --agent-verify)
let quitting = false;
let modelDownload;
let ollamaUpdating = false;
let engineSwitching = false;
let updateRestarting = false;
let updates;

const updateChannels = ['stable', 'rc', 'nightly'];
const updateModes = ['notify', 'download', 'auto'];
function updatePreferences() {
  const saved = config.getConfig().updates || {};
  const defaultChannel = app.getVersion().includes('-nightly.') ? 'nightly' : 'stable';
  return { channel: updateChannels.includes(saved.channel) ? saved.channel : defaultChannel,
    mode: updateModes.includes(saved.mode) ? saved.mode : 'notify' };
}

async function checkPreferredUpdates() {
  const { channel, mode } = updatePreferences();
  const result = await updates.check(channel);
  if (!result.supported || !result.candidate || updatePreferences().channel !== channel || updatePreferences().mode !== mode) return result;
  if (result.state === 'available' && mode === 'download') return updates.start(false, false, true);
  if (['available', 'downloaded'].includes(result.state) && mode === 'auto') void updates.start(false, true);
  return result;
}

async function applyUpdateWhenIdle(start, defer, migration = false) {
  const gateFile = path.join(config.ROOT, 'data', 'telegram-turn-lock.sqlite');
  const idle = () => !currentAbort && !runningProject && !modelDownload && !ollamaUpdating && !engineSwitching && !providerTest &&
    !delegation?.list().some(({ status }) => status === 'queued' || status === 'running') &&
    !(store && store.listConversations().some(({ id }) => store.getOrchestration(id)?.backgroundActive));
  const deadline = Date.now() + 24 * 60 * 60 * 1000;
  while (!quitting) {
    if (idle()) {
      try {
        const started = await telegramGate.gate(async () => {
          if (!idle()) return false;
          updateRestarting = true;
          try { if (migration) await closeTools(); await start(gateFile); }
          catch (error) { updateRestarting = false; if (migration) await initTools(); throw error; }
          quit();
          return true;
        }, { file: gateFile, wait: 0 });
        if (started) return;
      } catch (error) {
        if (!/database is (?:locked|busy)/i.test(error.message)) throw error;
      }
    }
    if (!defer || Date.now() >= deadline) throw new Error('Сначала завершите активные задачи или разрешите отложенное обновление');
    await require('node:timers/promises').setTimeout(3000, undefined, { ref: false });
  }
  throw new Error('Приложение завершает работу');
}

let store = null; // SQLite-хранилище (core/db.js)
let activeProjectTurn = null;
let currentConvId = null; // текущий диалог
let lastCompression = null; // {did, before, after, at}
let loopGuard = null; // guard агентного цикла (Phase 4: инструменты)
let toolRegistry = null; // реестр инструментов (Phase 4)
let closeMcp = null; // отключить MCP-серверы (Phase 4)

// Автозаголовок: первый вопрос пользователя становится названием диалога.
function autoTitleConversation(convId, userText) {
  try {
    if (!store) return;
    const conv = store.getConversation(convId);
    if (!conv || conv.title !== 'Новый диалог' || !userText) return;
    const title = String(userText).replace(/\s+/g, ' ').trim().slice(0, 40);
    if (title) store.setConversationTitle(convId, title);
  } catch (e) {
    /* ignore */
  }
}

// Сжатие контекста выполняет главная модель текущего настольного диалога.
function makeSummarizer(signal, activity, provider, settings) {
  return async (prompt) => {
    const invoke = (opts) => (settings ? llm.chatStream : llm.chatComplete)([{ role: 'user', content: prompt }], opts);
    const maxTokens = settings ? Math.min(settings.summary, settings.reserve) : 1024;
    if (settings && compress.estimateTokens([{ content: prompt }]) + maxTokens > settings.budget) {
      throw new Error('Вход сводки не помещается в рабочий бюджет');
    }
    const opts = { maxTokens, contextBudget: settings?.budget, temperature: 0, signal, provider, cachePrompt: settings?.cache, detectRepetition: settings?.repeatedText };
    const r = activity ? await activity.modelCall(invoke, opts, { summary: true }) : await invoke(opts);
    return (r && r.content) || '';
  };
}

// ---------- агент: лимиты, состояние задачи, запуск хода ----------
const RESUME_DIR = path.join(config.ROOT, 'data', 'agent-resume');

// Состояние задачи при остановке по лимиту/loop-guard (для «Продолжить
// выполнение»): полная история агентного хода, исходный вопрос, причина.
function resumeFile(convId) {
  return path.join(RESUME_DIR, String(convId) + '.json');
}
function saveAgentResume(convId, commit, state) {
  // SQLite is authoritative. Mirror the legacy file for older installations.
  commit?.(state);
  try {
    fs.mkdirSync(RESUME_DIR, { recursive: true });
    const file = resumeFile(convId);
    fs.writeFileSync(file + '.tmp', JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
    if (state.reason !== 'checkpoint') console.log('[lokalai] состояние задачи сохранено (conv ' + convId + ', причина: ' + (state.reason || '?') + ')');
  } catch (e) {
    console.error('[lokalai] saveAgentResume:', e);
  }
}
function loadAgentResume(convId, remoteSafe = remoteConversation(convId)) {
  try {
    const saved = store?.getRuntimeCheckpoint?.(convId);
    if (saved) return !!saved.remoteSafe === remoteSafe ? saved : null;
    const f = resumeFile(convId);
    if (!fs.existsSync(f)) return null;
    const state = JSON.parse(fs.readFileSync(f, 'utf8'));
    return state && !!state.remoteSafe === remoteSafe ? state : null;
  } catch (e) {
    return null;
  }
}
function deleteAgentResume(convId, clear = true) {
  if (clear) store?.clearRuntimeCheckpoint?.(convId);
  try {
    fs.unlinkSync(resumeFile(convId));
  } catch (e) {
    /* ignore */
  }
}

// Короткая строка результата шага для UI/SQLite (не больше 200 символов).
function stepSummary(s) {
  const raw = s && s.kind === 'tool' ? (s.ok ? s.result : s.error) : undefined;
  if (raw == null) return undefined;
  return inspect(raw, 200).text;
}

// Причины остановки, при которых задачу можно продолжить.
function isResumableReason(reason) {
  return reason === 'effect-unknown' || reason === 'max-steps' || reason === 'output-limit' || reason === 'workspace-permission' || reason === 'approval-required' || reason === 'generation-loop' || reason === 'semantic-loop' || reason === 'same-action-repeated' || reason === 'action-cycle' || reason === 'max-loops';
}

function dialogueTaskData({ convId, scope } = {}) {
  if (!store || !Number.isSafeInteger(convId) || !store.getConversation(convId)) return null;
  const owner = scope?.id || 'sandbox';
  const scoped = () => {
    const active = projectPermissions.chat(convId).active;
    if ((active || 'sandbox') !== owner) throw new Error('Рабочая директория хранилища изменилась');
    if (active) {
      const current = projectPermissions.scope(active);
      if (!current) throw new Error('Рабочая директория недоступна');
      return current;
    }
    return { check(file, operation) {
      const root = sandboxRoot({ manager: projectPermissions });
      const target = projectAccess({ convId, workspaceKind: 'sandbox', root }, projectPermissions).check(file, operation);
      return target;
    } };
  };
  scoped();
  return require('../core/tools/task-data').createTaskData({ store, convId, owner,
    check: (file, operation) => scoped().check(file, operation), authorize: scoped });
}

// Полный агентный ход: агентный цикл + сохранение в SQLite + состояние
// задачи + стриминг финального ответа. Возвращает объект результата
// (та же форма, что и chat:send для агентного пути).
function chatRegistry({ convId, remoteSafe, provider, projectFallback, controller, delegationCount = 0 }) {
  const cfg = config.getConfig();
  const scope = remoteSafe ? null : projectFallback || projectPermissions.scope(projectPermissions.chat(convId).active);
  const canShare = !projectFallback && !remoteSafe && projectPermissions.canShare(convId);
  let localRegistry = scope ? toolsIndex.buildTools(cfg, { scope, canShare: () => canShare && projectPermissions.canShare(convId) }) : toolRegistry;
  if (scope?.permissions?.().includes('share') && !provider && !projectFallback) {
    localRegistry.addMany(toolRegistry.list().filter(({ name }) => name.startsWith('browser.')));
  }
  if (provider) {
    localRegistry = createRegistry({ closed: true }).addMany(localRegistry.list().filter(({ name }) => !/^browser\.(?:upload_|handle_file_chooser$|telegram_|persist$)/.test(name)));
  }
  if (projectFallback && !projectFallback.id) {
    localRegistry = createRegistry({ closed: true }).addMany(localRegistry.list().filter(({ name }) => ['fs.read', 'fs.write', 'fs.edit', 'fs.list', 'system.which', 'system.version', 'system.environment'].includes(name)));
  }
  if (!remoteSafe && !provider) {
    const taskData = dialogueTaskData({ convId, scope });
    if (taskData) localRegistry = createRegistry({ closed: true }).addMany([...localRegistry.list(), ...taskData.tools]);
  }
  const delegated = canShare && !provider ? delegationTools(convId, controller.signal, delegationCount) : { tools: [], count: () => 0 };
  const legacySettings = delegated.sendWorker && modelSettings.autoDelegate ? modelSettings :
    { ...modelSettings, workers: modelSettings.workers.filter((worker) => !worker.provider) };
  const delegate = !canShare ? null : modelNetwork.delegationTool(legacySettings, controller.signal, delegated.sendWorker);
  const extra = [delegate, ...delegated.tools].filter(Boolean);
  if (provider) localRegistry = createRegistry({ closed: true }).addMany(localRegistry.list().filter(({ name }) => !name.startsWith('android.')));
  const registry = remoteSafe ? safeTools() : extra.length
    ? createRegistry({ closed: true }).addMany([...localRegistry.list(), ...extra]) : localRegistry;
  return { registry, delegated, scope };
}

async function runAgentTurn({ convId, prompt, history, remoteSafe = false, provider = projectPermissions.canShare(convId) ? primaryProvider(remoteSafe) : null, controller = new AbortController(), activity = workspace.turn(convId), profile, delegationCount = 0, projectId, projectFallback, restoredStrategy, modelLabel = provider?.model || config.getConfig().engine.modelId }) {
  currentAbort = controller;
  const t0 = Date.now();
  try {
    const cfg = config.getConfig();
    let compression = { did: false, before: 0, after: 0 };
    const gen = generation.resolve(cfg, profile, provider ? providerContext(provider) : currentSlotContext, remoteSafe);
    const route = projectFallback ? 'project' : 'action';
    const {ceiling:adaptiveCeiling,caps} = generation.allocate(gen,{engine:provider ? undefined : templateInfo?.outputLimit,
      project:projectFallback?.config?.output});
    const initial = Math.min(adaptiveCeiling,generation.initialOutput(gen,{goal:prompt}));
    const effort = generation.effort(gen,route,prompt,initial);
    profile = gen.level;
    if (projectFallback && !projectFallback.id) gen.checkpoints = false;
    activity.setLimit(gen.steps);
    const { registry, delegated, scope } = chatRegistry({ convId, remoteSafe, provider, projectFallback, controller, delegationCount });
    const view = await toolCatalog(registry, workspace.mode, scope);
    const api = activity.tools(registry, controller.signal, scope, projectPermissions.hasProjects());
    activity.event('catalog', { hash: view.hash, names: view.names, decisions: view.decisions });
    const feedback = !provider && !remoteSafe && !projectFallback && activity.actions && delegated.syncCount &&
      projectOrchestration?.directRecovery({run:activity.actions.owner,save:activity.actions.save,scope,prompt,
        policy:readProjectSettings(),schemas:view.schemas,names:view.names,signal:controller.signal,delegated,steps:gen.steps});
    const intermediateReplies = [];
    let finalReply = {};
    async function callAgentModel(messages, opts) {
      if (feedback) {
        const prepared = await feedback.prepare(messages,opts);
        if (prepared.toolCalls || prepared.recoveryUnavailable) return prepared;
        messages = prepared;
      }
      return activity.modelCall(async (options) => {
        let timer;
        let draft = {};
        const flush = () => {
          clearTimeout(timer);
          timer = null;
          if (Object.keys(draft).length) publish('workspace:draft', { convId, model: modelLabel, ...draft });
          draft = {};
        };
        finalReply = {};
        const collect = (field, delta, full) => {
          finalReply[field] = full;
          draft[field] = (draft[field] || '') + delta;
          if (!timer) timer = setTimeout(flush, 50);
        };
        try {
          if (provider && !projectPermissions.canShare(convId)) throw new Error('Передача данных проекта запрещена');
          const reply = await llm.chatStream(messages, {
            ...options,
            ...inference(generation.effort(gen,route,prompt,options.maxTokens), provider, options.thinking === 'off'),
            provider, contextBudget: gen.budget,
            onDelta: (delta, full) => collect('content', delta, full),
            onReasoningDelta: (delta, full) => collect('reasoning', delta, full),
          });
          if (feedback) feedback.response(reply);
          if (!reply.aborted && (['repetition', 'reasoning-limit'].includes(reply.finishReason) || badToolBatch(reply))) {
            draft = {};
            finalReply = {};
            publish('workspace:draft', { convId, discard: true });
            return reply;
          }
          flush();
          finalReply = { content: reply.content, reasoning: reply.reasoning };
          if (!reply.aborted && reply.toolCalls?.length) {
            if (finalReply.content || finalReply.reasoning) {
              intermediateReplies.push(finalReply);
              publish('workspace:draft', { convId, model: modelLabel, stepComplete: true, ...finalReply });
            }
            finalReply = {};
          }
          return reply;
        } catch (error) {
          draft = {};
          finalReply = {};
          publish('workspace:draft', { convId, discard: true });
          throw error;
        } finally {
          flush();
        }
      }, opts, { agent: true });
    }
    let strategyState = restoredStrategy;
    const ag = agentMod.createAgent({
      llm: { chatComplete: callAgentModel }, actions: activity.actions && { ...activity.actions,
        policy: name => require('../core/action-journal').policyKey(scope, [view.hash,view.decisions[name]]) },
      tools: { ...api, openai: () => view.schemas, call(name, args) {
        if (view.names.includes(name)) return api.call(name, args);
        const reason = view.decisions[name];
        const code = reason ? 'TOOL_DENIED' : 'TOOL_UNAVAILABLE';
        const error = reason ? 'Инструмент запрещён политикой' : 'Инструмент отсутствует в текущем каталоге';
        activity.event('tool', { name, state: 'denied', code, result: error });
        return { ok: false, code, error };
      } },
      onCatalog: wire => activity.event('catalog-wire', wire),
      system: agentMod.agentSystemPrompt({ names: view.names, isolated: !!view.schemas.find(s=>s.function.name==='terminal.run')?.function.parameters.properties?.executable }) +
        '\n' + effort.instruction + (scope ? '\nРабочая директория: ' + JSON.stringify(scope.root) +
        '\nРазрешения проекта: ' + (scope.permissions?.().join(', ') || 'локальные файловые инструменты с подтверждением записи') +
        '. Используй относительные пути. При отказе выбери разрешённую альтернативу или сообщи о блокировке.' : ''),
      takeUpdates: delegated.takeUpdates,
      ackUpdates: delegated.ackUpdates,
      onUpdateIteration: () => {
        if (finalReply.content || finalReply.reasoning) {
          intermediateReplies.push(finalReply);
          publish('workspace:draft', { convId, stepComplete: true, model: modelLabel, ...finalReply });
        }
        finalReply = {};
      },
      autoRaiseBrowserLimit: false,
      redactErrors: remoteSafe,
      strategies: !remoteSafe && !provider && registry.get('data.read') ? {
        state: strategyState,
        save(state) { strategyState = state; },
        context: () => ({ datasets: store.listDatasets(convId, scope?.id || 'sandbox') }),
      } : undefined,
      safety: cfg.safety || {},
      limits: { ...cfg.limits, maxAgentSteps: gen.steps, maxToolResultChars: gen.toolChars },
      generation: {...gen,output:initial,adaptiveCeiling,caps}, checkBudgetInTransport: true,
      budgetAssistance: !!feedback, onRepeatedAction: feedback?.recoverLoop, onRecovery: feedback?.recover,
      signal: controller.signal,
      // Автоматическое сжатие контекста внутри цикла (ARCHITECTURE.md §4).
      compression: gen.compress ? {
        budgetTokens: gen.threshold, keepRecent: gen.keep, summaryTokens: gen.summary,
        summarizer: makeSummarizer(controller.signal, activity, provider, gen),
      } : null,
      onCheckpoint: gen.checkpoints && convId ? (messages) => {
        saveAgentResume(convId, activity.checkpoint, { prompt, projectId, runtimeId: activity.actions?.owner.id, remoteSafe, profile, history: messages, strategyState, workspaceId: scope?.id ?? null, providerRequests: delegated.count(), reason: 'checkpoint', limit: gen.steps, at: Date.now() });
      } : undefined,
      onCompressed: (s) => {
        if (store && convId && s) {
          try {
            store.setConversationSummary(convId, s);
          } catch (e) {
            /* ignore */
          }
        }
      },
      onStep: (s) => {
        if (feedback) feedback.observe(s);
        activity.legacyStep(s);
        if (s.kind === 'strategy-recovery') diagnosticLog.write('INFO', { component: 'Agent', phase: 'strategy-recovery', convId, origin: s.origin, step: s.step });
        publish('chat:step', {
          ...s,
          args: s.args == null || s.name?.startsWith('delegate.') ? undefined : redactValue(s.args).data,
          result: s.result == null ? undefined : redactValue(s.result).data,
          error: s.error == null ? undefined : inspect(s.error).text,
          guard: s.guard ? { ok: s.guard.ok, reason: s.guard.reason } : undefined,
        });
      },
    });
    let r;
    try { r = await ag.run({ prompt, history: history || [] }); }
    finally { if (feedback) feedback.finish(); }
    if (r.reason !== 'done') diagnosticLog.write('INFO', { component: 'Agent', phase: 'generation', convId, reason: r.reason });
    // On a tool-step limit the agent may return the last intermediate text as a fallback.
    const { content: finalContent = '', reasoning: finalReasoning = null } = finalReply;
    // Сжатие ВНУТРИ цикла — в общий статус хода.
    if (r.compression && r.compression.did) {
      compression.did = true;
      compression.before = Math.max(compression.before || 0, r.compression.before);
      compression.after = r.compression.after;
    }
    const resumable = r.reason === 'approval-required' || gen.checkpoints && (isResumableReason(r.reason) || (['llm-error', 'aborted'].includes(r.reason) && !!loadAgentResume(convId, remoteSafe)));
    if (resumable && Array.isArray(r.history) && r.history.length) {
      saveAgentResume(convId, activity.checkpoint, { prompt, projectId, runtimeId: activity.actions?.owner.id, remoteSafe, profile, history: r.history, strategyState, workspaceId: scope?.id ?? null, providerRequests: delegated.count(), reason: r.reason, limit: r.limit, at: Date.now() });
    } else if (r.reason === 'done') {
      deleteAgentResume(convId, !activity.checkpoint);
    }
    const work = activity.snapshot();
    const agentInfo = {
      reason: r.reason,
      llmCalls: r.llmCalls, retries: r.retries, loopStops: r.loopStops, loopChannel: r.loopChannel,
      limit: r.limit,
      resumable,
      partial: !!r.partial,
      compression: r.compression || null,
      steps: (r.steps || []).map((s) => ({
        kind: s.kind,
        name: s.name || null,
        ok: s.ok, code: s.code, phase: s.phase, actionId: s.actionId, source: s.source,
        ms: s.ms,
        error: s.error ? inspect(s.error).text : undefined,
        summary: stepSummary(s),
        guard: s.guard && s.guard.reason !== 'ok' ? s.guard.reason : undefined,
        limit: s.limit,
      })),
    };
    // Сохраняем ответ ассистента (usage — сумма всех LLM-вызовов хода).
    if (store && convId) {
      store.addMessage(convId, {
        role: 'assistant',
        content: finalContent,
        reasoning: finalReasoning,
        usage: r.usage && (r.usage.prompt_tokens != null || r.usage.total_tokens != null) ? r.usage : null,
        meta: { kind: 'agent', timing: { ms: Date.now() - t0 }, aborted: r.reason === 'aborted', agent: agentInfo, workspace: work, intermediateReplies, model: modelLabel },
      });
      store.touchConversation(convId);
    }
    if (finalContent) publish('chat:delta', { delta: finalContent, content: finalContent, model: modelLabel });
    let result;
    if (r.reason === 'aborted' || controller.signal.aborted) {
      result = {
        ok: false,
        aborted: true,
        error: 'остановлено',
        convId,
        content: finalContent || null,
        usage: r.usage || null,
        compression,
        agent: agentInfo,
        resumable: false,
        partial: false,
        limit: r.limit,
      };
    } else if (r.reason === 'done') {
      result = {
        ok: true,
        content: finalContent,
        reasoning: null,
        usage: r.usage || null,
        timing: { ms: Date.now() - t0, tokPerSec: null },
        convId,
        compression,
        agent: agentInfo,
        resumable: false,
        partial: false,
        limit: r.limit,
      };
    } else {
      let stopText;
      if (r.reason === 'generation-loop') stopText = 'зацикливание генерации';
      else if (r.reason === 'effect-unknown') stopText = r.error;
      else if (r.reason === 'semantic-loop') stopText = r.error || 'Повтор безрезультатной стратегии, данные сохранены';
      else if (r.reason === 'approval-required') stopText = r.error;
      else if (r.reason === 'workspace-permission') stopText = r.error || 'доступ к рабочей директории отклонён';
      else if (r.reason === 'output-limit') stopText = 'достигнут лимит выходных токенов';
      else if (r.reason === 'max-steps') stopText = 'лимит шагов (' + (r.limit || '?') + ')';
      else if (r.reason === 'agent-error') stopText = 'внутренняя ошибка агента: ' + (r.error || 'см. data/errors.log');
      else if (r.reason === 'llm-error') stopText = 'ошибка модели: ' + (r.error || 'неизвестно');
      else stopText = 'loop-guard: ' + r.reason;
      result = {
        ok: false,
        error: 'агент остановлен: ' + stopText + (r.partial ? ', частичный результат сохранён' : ''),
        convId,
        content: finalContent || null,
        usage: r.usage || null,
        compression,
        agent: agentInfo,
        resumable,
        partial: !!r.partial,
        limit: r.limit,
      };
    }
    if (r.workspaceCode) {
      const diagnostic = diagnose(Object.assign(new Error(r.error), { code: r.workspaceCode, stopReason: r.reason }),
        'workspace', { convId });
      Object.assign(result, { error: diagnostic.message, diagnostic });
    }
    lastChatResult = result; // --agent-verify читает результат на main-стороне
    return { ...result, reasoning: finalReasoning, workspace: work, model: modelLabel, retries: r.retries,
      loopStops: r.loopStops, loopChannel: r.loopChannel,
      stopReason: r.reason === 'generation-loop' ? 'repetition' : ['workspace-permission', 'approval-required'].includes(r.reason) ? r.reason : null,
      offerDelegation: !remoteSafe && r.reason === 'generation-loop' && r.loopStops > 1 };

  } catch (e) {
    if (controller.signal.aborted) return { ok: false, aborted: true, error: 'остановлено', convId };
    const diagnostic = diagnose(e, e.phase || 'submission', { convId });
    return { ok: false, error: diagnostic.message, diagnostic, convId };
  }
}

function remoteConversation(convId) {
  return !!(convId && (store?.hasRemoteMessages(convId) || telegramSettings.isRemoteConversation(convId) ||
    store?.getConversation(convId)?.title === 'Telegram'));
}

function ipcConversationsItems() {
  try {
    return store ? store.listConversations().map((c) => ({ id: c.id, title: c.title, updated: c.updated })) : [];
  } catch (e) {
    return [];
  }
}

// ---------- иконка трея: PNG 32x32 генерируем на лету (без внешних файлов) ----------
function crc32(buf) {
  if (zlib.crc32) return zlib.crc32(buf) >>> 0;
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function makeSolidPng(size, rgba) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0; // filter 0
    for (let x = 0; x < size; x++) {
      const o = rowStart + 1 + x * 4;
      raw[o] = rgba[0];
      raw[o + 1] = rgba[1];
      raw[o + 2] = rgba[2];
      raw[o + 3] = rgba[3];
    }
  }
  function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function emergencyStop() {
  currentAbort?.abort();
  providerTest?.abort();
  delegation?.cancelAll();
  if (remoteHost) {
    closeRemoteHost();
    remoteHostStatus = 'Хост остановлен. Чтобы запустить его снова, сохраните режим хоста.';
  }
  if (modelWorker) {
    closeModelWorker();
    modelWorkerStatus = 'Остановлен. Для запуска перезапустите LokalAI';
  }
  try {
    telegramSettings.disable();
  } catch {
    return { ok: false, error: 'Не удалось отключить Telegram' };
  }
  return { ok: true };
}

// ---------- IPC ----------
function registerIpc() {
  const handle = (name, callback) => ipcMain.handle(name, async (evt, ...args) => {
    try {
      if (updateRestarting && name !== 'updates:state') return { ok: false, error: 'Приложение перезапускается для обновления' };
      diagnosticLog.write('DEBUG', { component: 'IPC', phase: name });
      const result = await callback(evt, ...args);
      if (name === 'workspace:logs') {
        return [...diagnosticLog.recent().reverse().map((entry) => ({
          at: entry.time, source: [entry.level, entry.component, entry.phase, entry.message].join(' · '),
        })), ...result];
      }
      // A fulfilled application response may report a refusal or a resumable stop.
      return result;
    } catch (error) {
      const diagnostic = diagnose(error, error?.phase || (name.startsWith('project:') ? 'recovery' : 'ipc'));
      return { ok: false, error: diagnostic.message, diagnostic };
    }
  });
  const projectState = () => ({ ok: true, projects: projectPermissions.list().map((project) => ({
    ...project, activeTask: projectPermissions.chat(activeProjectTurn).active === project.id ? activeProjectTurn : null,
  })),
    active: projectPermissions.chat(currentConvId).active,
    sandbox: (() => { try { return { root: sandboxRoot() }; } catch (error) { return { code: error.code }; } })(),
    remote: remoteConversation(currentConvId) });
  handle('project:permissions', async (evt, input = {}) => {
    if (!fromMainFrame(evt)) return { ok: false };
    const convId = currentConvId;
    try {
      if (input.action === 'pick') {
        const picked = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
        if (picked.canceled) return projectState();
        input = { ...input, action: 'add', root: picked.filePaths[0] };
      }
      if (input.action === 'add' && input.activate && (convId !== currentConvId || remoteConversation(convId) || !convId || currentAbort)) {
        throw new Error('Выбор проекта доступен в локальном чате без активной задачи');
      }
      if (input.action === 'add') {
        const id = projectPermissions.add(input.root);
        if (input.activate) projectPermissions.bind(convId, id);
      }
      if (input.action === 'bind') {
        if (!convId || remoteConversation(convId) || currentAbort) throw new Error('Выбор проекта доступен в локальном чате без активной задачи');
        projectPermissions.bind(convId, input.id);
      }
      if (input.action === 'android-policy') {
        projectPermissions.setAndroidPolicy(input.id, input.policy, input.section);
        if (projectPermissions.chat(activeProjectTurn ?? runningProject?.convId).active === input.id) currentAbort?.abort();
      }
      if (input.action === 'diagnostics-policy') {
        projectPermissions.setDiagnostics(input.id, input.enabled);
        if (!input.enabled && projectPermissions.chat(activeProjectTurn ?? runningProject?.convId).active === input.id) {
          currentAbort?.abort();
        }
      }
      if (input.action === 'terminal-policy') {
        if (input.policy === 'autonomous') {
          const scope = projectPermissions.scope(input.id);
          if (!scope || remoteConversation(convId) || currentAbort || runningProject) return { ...projectState(), ok: false, error: 'Дождитесь остановки задачи в локальном чате' };
          const answer = await workspace.confirm({
            type: 'warning', title: 'Автономный проект', message: 'Разрешить автономную разработку в ' + scope.root + '?',
            detail: 'Будут выданы права чтения, просмотра, создания, изменения, Git и терминала этой папки. Для проекта используйте отдельную папку без секретов. Эти права сохраняются до отзыва в настройках. Docker загрузит среду из официальных образов Gradle, Node и Python. Скрипты запускаются в одноразовом Linux-контейнере со снимком проекта.\n\nСеть разрешает передачу данных, включая данные проекта, по соединениям с указанными серверами на порт 443. Включайте только для доверенного кода.\n' +
              [...require('../core/tools/dev-transport').registries].join(', '),
            buttons: ['Отмена', 'Разрешить без сети', 'Разрешить с загрузкой зависимостей'], defaultId: 0, cancelId: 0, noLink: true,
          });
          if (![1,2].includes(answer.response)) return projectState();
          try {
            const image = await require('../core/tools/dev-sandbox').provision();
            if (currentAbort || runningProject || !projectPermissions.list().some(p => p.id === input.id && p.available)) throw new Error('Состояние проекта изменилось');
            projectPermissions.setTerminalPolicy(input.id, input.policy, image, answer.response === 2);
          } catch (error) {
            return { ...projectState(), ok: false, error: 'Изоляция недоступна. Режим не изменён. ' + (error.blocker?.reason || error.message) };
          }
        } else {
          if (projectPermissions.chat(activeProjectTurn ?? runningProject?.convId).active === input.id) currentAbort?.abort();
          projectPermissions.setTerminalPolicy(input.id, input.policy);
        }
      }
      if (input.action === 'approve-command') {
        const scope = projectPermissions.scope(input.id);
        const tool = scope && toolsIndex.buildTools(config.getConfig(), { scope }).get('terminal.run');
        const approved = tool?.safeCommand({ cmd: input.cmd, cwd: input.cwd });
        if (!approved) return { ...projectState(), ok: false, error: 'Команда или её аргументы не входят в проверенный набор' };
        scope.rememberCommand(approved.key, 'always');
      }
      if (input.action === 'trust-commands') {
        if (input.enabled !== true && projectPermissions.chat(activeProjectTurn ?? runningProject?.convId).active === input.id) {
          currentAbort?.abort();
        }
        projectPermissions.trustCommands(input.id, input.enabled === true);
      }
      if (input.action === 'save' || input.action === 'remove') {
        if (projectPermissions.chat(activeProjectTurn ?? runningProject?.convId).used.includes(input.id)) currentAbort?.abort();
        if (input.action === 'save') projectPermissions.set(input.id, input.permissions);
        else projectPermissions.remove(input.id);
        for (const chatId of projectPermissions.chatsFor(input.id)) {
          if (!projectPermissions.canShare(chatId)) {
            for (const task of delegation?.list(chatId) || []) delegation.cancel(task.task_id);
          }
        }
      }
      if (input.action === 'open') {
        const target = projectPermissions.list().find(({ id, available }) => id === input.id && available);
        if (!target) throw new Error('Директория недоступна');
        const error = await shell.openPath(target.root);
        if (error) throw new Error(error);
      }
      if (input.action && input.action !== 'open') publish('project:changed', { convId });
      return projectState();
    } catch (error) {
      const diagnostic = diagnose(error, 'workspace', { convId: input.action === 'bind' || input.activate ? convId : null });
      return { ...projectState(), ok: false, code: diagnostic.code, error: diagnostic.message, diagnostic };
    }
  });

  require('../telegram/ipc').register(ipcMain);
  workspace.register({ handle });
  const fromMainFrame = (evt) => win && evt.sender === win.webContents && evt.senderFrame === win.webContents.mainFrame;
  function generationState() {
    const cfg = config.getConfig();
    const settings = generation.read(cfg);
    return { ok: true, settings, fields: generation.fields, levels: generation.levels,
      actual: currentSlotContext, configured: cfg.engine.contextSize, backend: cfg.engine.backend || 'llama.cpp',
      effective: generation.resolve(cfg, settings.level, currentSlotContext) };
  }
  handle('settings:catalog', (evt) => fromMainFrame(evt) ? catalog() : []);
  handle('settings:window', (evt, input) => {
    if (!fromMainFrame(evt)) return { ok: false };
    const cfg = config.getConfig();
    if (input) {
      const previous = cfg.window;
      cfg.window = windowSettings(input.reset === true ? windowDefaults : input);
      try { config.saveConfig(); } catch (error) { cfg.window = previous; throw error; }
      applyWindowSettings(cfg.window);
    }
    return { ok: true, settings: windowSettings(cfg.window), loginSupported: process.platform === 'win32' };
  });
  voiceService.register(handle, fromMainFrame, () => win, publish);
  handle('intent:settings', (evt, input) => {
    if (!fromMainFrame(evt)) return { ok: false };
    const cfg = config.getConfig();
    const workspaceId = projectPermissions.chat(currentConvId).active;
    const previous = cfg.intent;
    const settings = { mode: previous?.mode || 'auto', projects: { ...previous?.projects } };
    if (input?.global !== undefined) settings.mode = intent.mode(input.global);
    if (input?.project !== undefined && workspaceId) {
      if (input.project === '') delete settings.projects[workspaceId];
      else settings.projects[workspaceId] = intent.mode(input.project);
    }
    if (input) {
      cfg.intent = settings;
      try { config.saveConfig(); } catch (error) { cfg.intent = previous; throw error; }
    }
    return { ok: true, global: settings.mode, project: settings.projects[workspaceId] || '', workspaceId,
      effective: settings.projects[workspaceId] || settings.mode };
  });
  handle('intent:compile', async (evt, input = {}) => {
    const convId = currentConvId;
    if (!fromMainFrame(evt) || !convId || !store || useRemoteChat(false) || remoteConversation(convId)) return { ok: false };
    const workspaceId = projectPermissions.chat(convId).active;
    const cfg = config.getConfig();
    const mode = cfg.intent?.projects?.[workspaceId] || cfg.intent?.mode || 'auto';
    const saved = store.getIntent(convId);
    if (input.action === 'restore') return { ok: true, mode, draft: saved?.spec && saved.workspaceId === workspaceId ? saved : null };
    if (input.action === 'readiness' && saved?.workspaceId === workspaceId && saved?.spec) {
      if (currentAbort || runningProject) return { ok: false, error: 'Дождитесь окончания активной задачи' };
      // Older drafts could be blocked by Android heuristics before a plan existed.
      // Concrete stage requirements are checked by the orchestrator at execution.
      saved.blocker = null;
      store.saveIntent(convId, saved);
      return { ok: true, mode, draft: saved };
    }
    if (input.action === 'clear') {
      if (saved?.spec && saved.workspaceId===workspaceId && saved.recovery?.id && saved.recovery.id===input.submit) {
        store.saveIntent(convId,{workspaceId,submitted:true,recovery:saved.recovery});
      } else store.clearIntent(convId);
      return {ok:true,mode};
    }
    if (mode === 'direct') return { ok: true, mode };
    if (currentAbort || runningProject || engineSwitching || ollamaUpdating) return { ok: false, error: 'Дождитесь окончания активной задачи' };
    const command = input.command;
    const invalid = textError(command) || ipcError(input);
    if (invalid) return { ok: false, error: invalid };

    const previous = saved?.spec && saved.workspaceId === workspaceId && input.action === 'reply' ? saved : null;
    const run = projectOrchestration?.get(convId);
    // A reply belongs to the existing draft even when it looks like a command.
    if (projectIntent(run, command) || (!previous && !['project','clarify'].includes(requestRoute(command)))) {
      return { ok:true, mode, passthrough:true };
    }
    const original = previous?.spec.original || command;
    const answers = [...(previous?.answers || []), ...(previous ? [{ question: previous.spec.question, answer: command }] : [])];
    const policy = readProjectSettings();
    const project = workspaceId ? projectPermissions.get(workspaceId) : null;
    const controller = new AbortController();
    currentAbort = controller;
    let phase = 'context';
    try {
      const provider = projectPermissions.canShare(convId) ? primaryProvider(false) : null;
      const supportsTools = provider || (!cfg.engine.localGguf && (!ollama.enabled(cfg.engine) ||
        cfg.engine.structuredTools || (await ollama.capabilities(cfg.engine))?.tools === true));
      const chat = supportsTools && cfg.agent?.enabled !== false && toolRegistry && chatRegistry({ convId, provider, controller });
      const chatView = chat ? await toolCatalog(chat.registry, workspace.mode, chat.scope) : null;
      const projectView = workspaceId && supportsTools ?
        await projectCatalog({ id: run?.id || 'preview', convId, workspaceId, config: policy },
          projectPermissions, store, controller.signal, workspace.mode, true) : null;
      const view = projectView || chatView;
      const context = {
        project: project?.root || null,
        history: store.recentIntentMessages(convId).map((item) => ({ ...item, content: delegation?.redact(item.content) ?? item.content })),
        constraints: policy.constraints,
        permissions: project?.permissions || {},
        model: cfg.engine.modelId,
        budgets: { context: policy.context, steps: policy.steps, tokens: policy.tokenBudget },
        tools: view?.names || [], toolScope: projectView ? 'project' : 'chat',
        confirm: view?.names.filter(name => view.decisions[name] === 'confirm') || [],
        toolRule: 'Доступ к каждому инструменту определяется действующей политикой проекта и подтверждениями при выполнении.',
        lastPlan: run && { status: run.status, stages: run.tasks.slice(-8).map(({ title, status }) => ({ title, status })),
          error: run.errors?.at(-1)?.error },
      };
      phase = 'transport';
      const gen = generation.resolve(cfg,input.level ?? input.profile,currentSlotContext);
      let requested = generation.initialOutput(gen,{goal:original});
      let retry = false;
      const {spec,recovery} = await projectOrchestration.compileIntent({convId,workspaceId,policy,original,answers,context,mode,previous,
        signal:controller.signal,generate:(messages,remaining)=>telegramGate.gate(async()=>{
          const {output:maxTokens,caps}=generation.allocate(gen,{requested,engine:templateInfo?.outputLimit,
            project:policy.output,input:compress.estimateTokens(messages),remaining});
          if (!maxTokens) throw Object.assign(new Error('Недостаточно бюджета для ТЗ'),{code:'INPUT_BUDGET'});
          const result=await llm.chatStream(messages,{
            signal:controller.signal,provider:null,contextBudget:gen.budget,adaptive:true,budgetCaps:caps,
            maxTokens,...inference(generation.effort(gen,'intent',original,maxTokens),null,retry),temperature:0.15,timeoutMs:90000,
          });
          retry = true;
          if (result.finishReason==='length') requested = result.allocatedOutput*2;
          return result;
        },{signal:controller.signal})});
      controller.signal.throwIfAborted();
      const draft = { workspaceId, answers, spec, blocker:null, catalogHash:view?.hash, recovery };
      phase = 'storage';
      store.saveIntent(convId, draft);
      return { ok: true, mode, draft };
    } catch (error) {
      if (controller.signal.aborted) return { ok:false, error:'Интерпретация отменена' };
      const failure = intent.failure(error.phase === 'spec' || error.phase === 'generation' ? error.phase : phase, error, error.result,
        [cfg.engine.apiKey, cfg.engineProfiles?.legacy?.apiKey, engineHttp.current().apiKey],
        value => delegation?.redact(value) ?? value);
      if ([engineHttp.code, 'INPUT_BUDGET'].includes(error.code)) {
        failure.code = error.code;
        failure.message = diagnosticReport(error, phase).message;
      }
      if (error.escalation) failure.message += ' · Эскалация · ' + error.escalation;
      const diagnostic = diagnose(error, phase, { convId, level:'WARN', failure });
      return { ok:false, code:diagnostic.code, error:diagnostic.message, diagnostic };
    } finally { if (currentAbort === controller) currentAbort = null; }
  });
  handle('generation:get', (evt) => fromMainFrame(evt) ? generationState() : { ok: false });
  handle('generation:save', (evt, input) => {
    const level = input?.level ?? generation.levelOf(input?.profile,null);
    if (!fromMainFrame(evt) || !Object.hasOwn(generation.levels, level)) return { ok: false };
    const cfg = config.getConfig();
    const previous = cfg.generation;
    try {
      const custom = generation.validate(input.custom);
      const capacity = currentSlotContext || cfg.engine.contextSize;
      if (capacity && (custom.budget > capacity || custom.reserve >= capacity ||
          custom.threshold > (custom.budget || capacity) - custom.reserve)) {
        throw new Error('Рабочий бюджет, порог или резерв превышают доступный контекст');
      }
      cfg.generation = { ...previous, level, custom: { ...previous?.custom, ...custom } };
      config.saveConfig();
      return generationState();
    } catch (error) {
      cfg.generation = previous;
      return { ok: false, error: error.message };
    }
  });
  handle('generation:level', (evt, level) => {
    if (!fromMainFrame(evt) || !Object.hasOwn(generation.levels, level)) return { ok: false };
    const cfg = config.getConfig();
    const previous = cfg.generation;
    try {
      cfg.generation = { ...previous, level, custom: { ...previous?.custom, ...generation.read(cfg).custom } };
      config.saveConfig();
      return generationState();
    } catch {
      cfg.generation = previous;
      return { ok: false };
    }
  });
  const remoteState = () => ({ ok: true, settings: remoteSettings, status: remoteHostStatus });
  handle('remote:settings', (evt) => fromMainFrame(evt) ? remoteState() : { ok: false });
  handle('remote:save', async (evt, input) => {
    if (!fromMainFrame(evt)) return { ok: false };
    if (currentAbort || remoteChanging) return { ok: false, error: 'Дождитесь завершения текущего действия' };
    let saved;
    try {
      saved = remoteControl.validateSettings(input);
    } catch (error) {
      return { ok: false, error: error.message };
    }
    remoteChanging = true;
    try {
      if (remoteHost && JSON.stringify(saved) === JSON.stringify(remoteSettings)) return remoteState();
      fs.mkdirSync(path.dirname(remoteSettingsFile), { recursive: true });
      fs.writeFileSync(remoteSettingsFile + '.tmp', JSON.stringify(saved, null, 2), { mode: 0o600 });
      fs.renameSync(remoteSettingsFile + '.tmp', remoteSettingsFile);
      closeRemoteHost();
      remoteSettings = saved;
      remoteHostStatus = '';
      await activateRemoteHost();
      if (remoteHost) void autoStartEngine();
      return remoteState();
    } catch {
      return { ok: false, error: 'Не удалось сохранить Remote control' };
    } finally {
      remoteChanging = false;
    }
  });
  handle('remote:check', async (evt) => {
    if (!fromMainFrame(evt) || remoteSettings.mode !== 'client') return { ok: false, error: 'Сначала сохраните режим клиента' };
    try {
      const ready = await remoteControl.check(remoteSettings);
      return { ok: true, ready };
    } catch (error) {
      return { ok: false, error: 'Не удалось подключиться к хосту. ' + error.message };
    }
  });
  handle('documents:setup', async (evt) => {
    if (!fromMainFrame(evt) || process.platform !== 'win32') return { ok: false };
    const error = await shell.openPath(path.join(config.ROOT, 'launcher', 'Install-Documents.cmd'));
    return error ? { ok: false, error } : { ok: true };
  });
  handle('documents:attach', async (evt, payload) => {
    if (!win || evt.sender !== win.webContents || evt.senderFrame !== win.webContents.mainFrame ||
        currentAbort || remoteSettings.mode === 'client' || remoteConversation(currentConvId)) return { ok: false, error: 'Вложения недоступны в текущем диалоге' };
    const { name, bytes } = payload || {};
    if (typeof name !== 'string' || !(bytes instanceof Uint8Array) || !bytes.length || bytes.length > maxInput) {
      return { ok: false, error: 'Требуется файл до 25 МиБ' };
    }
    const format = path.extname(name).slice(1).toLowerCase();
    if (!inputFormats.has(format)) return { ok: false, error: 'Формат не поддерживается' };
    const cfg = config.getConfig();
    const scope = projectPermissions.scope(projectPermissions.chat(currentConvId).active);
    const base = scope?.root || config.sandboxPath(cfg);
    const filename = 'document-' + randomUUID() + '.' + format;
    try {
      if (!scope) await fs.promises.mkdir(base, { recursive: true });
      const target = scope ? scope.check(filename, 'create') : path.join(base, filename);
      fs.writeFileSync(target, bytes, { flag: 'wx' });
      return { ok: true, path: filename };
    } catch (error) {
      return { ok: false, error: error.code === 'ACCESS_DENIED' ? error.message : 'Не удалось сохранить копию документа' };
    }
  });
  handle('browser:settings', (evt) => {
    if (!win || evt.sender !== win.webContents || evt.senderFrame !== win.webContents.mainFrame) return { ok: false };
    return { ok: true, settings: browserSettings };
  });
  handle('browser:save', async (evt, input) => {
    if (!win || evt.sender !== win.webContents || evt.senderFrame !== win.webContents.mainFrame) return { ok: false };
    if (currentAbort || browserChanging) return { ok: false, error: 'Дождитесь завершения текущего действия' };
    if (!validateBrowserSettings(input)) return { ok: false, error: 'Проверьте режим браузера и порт от 1024 до 65535' };
    if (input.mode === browserSettings.mode && input.channel === browserSettings.channel && input.port === browserSettings.port) return { ok: true, settings: browserSettings };
    browserChanging = true;
    try {
      await toolRegistry?.get('browser.close')?.run();
      const saved = { mode: input.mode, channel: input.channel, port: input.port };
      fs.mkdirSync(path.dirname(browserSettingsFile), { recursive: true });
      fs.writeFileSync(browserSettingsFile + '.tmp', JSON.stringify(saved, null, 2), { mode: 0o600 });
      fs.renameSync(browserSettingsFile + '.tmp', browserSettingsFile);
      browserSettings = saved;
      return { ok: true, settings: saved };
    } catch {
      return { ok: false, error: 'Не удалось переключить браузер' };
    } finally {
      browserChanging = false;
    }
  });
  handle('models:settings', (evt) => {
    if (!win || evt.sender !== win.webContents || evt.senderFrame !== win.webContents.mainFrame) return { ok: false };
    return { ok: true, settings: modelSettings, status: modelWorkerStatus, ...providerState() };
  });
  handle('models:state', (evt) => fromMainFrame(evt) ? providerState() : {});
  handle('models:cancel', (evt, id) => ({ ok: !!(fromMainFrame(evt) && typeof id === 'string' && delegation?.cancel(id)) }));
  handle('models:abort-test', (evt) => { if (fromMainFrame(evt)) providerTest?.abort(); });
  handle('models:test', async (evt, input) => {
    if (!fromMainFrame(evt) || !delegation || providerTest || currentAbort) {
      return { ok: false, error: 'Проверка сейчас недоступна' };
    }
    const controller = new AbortController();
    providerTest = controller;
    try {
      const check = input?.text === undefined;
      const result = await delegation.direct(input?.provider, check ? 'Ответь одним словом: OK.' : input.text, {
        signal: controller.signal, check,
      });
      return { ok: true, ...result };
    } catch (error) {
      return { ok: false, error: controller.signal.aborted ? 'Запрос отменён' : error.message };
    } finally {
      providerTest = null;
    }
  });
  handle('models:save', (evt, input) => {
    if (!win || evt.sender !== win.webContents || evt.senderFrame !== win.webContents.mainFrame) return { ok: false };
    if (currentAbort || providerTest) return { ok: false, error: 'Дождитесь завершения текущего запроса' };
    let saved;
    try {
      saved = modelNetwork.validateSettings(input);
      if (saved.escalation?.enabled) {
        const chosen = p => p.id === saved.escalation.provider;
        const prior = modelSettings.providers.find(chosen);
        const next = saved.providers.find(chosen);
        if (!prior || prior.url !== next.url || prior.model !== next.model || prior.keyEnv !== next.keyEnv) {
          throw new Error('Сначала сохраните изменённый профиль без консультаций и заново подтвердите передачу данных.');
        }
      }
    } catch (error) {
      return { ok: false, error: error.message };
    }
    try {
      fs.mkdirSync(path.dirname(modelSettingsFile), { recursive: true });
      fs.writeFileSync(modelSettingsFile + '.tmp', JSON.stringify(saved, null, 2), { mode: 0o600 });
      fs.renameSync(modelSettingsFile + '.tmp', modelSettingsFile);
      const workerChanged = JSON.stringify([modelSettings.listener, modelSettings.primary, modelSettings.providers]) !==
        JSON.stringify([saved.listener, saved.primary, saved.providers]);
      if (JSON.stringify(modelSettings.providers) !== JSON.stringify(saved.providers)) {
        delegation?.cancelAll();
        delegation?.clearStats();
      }
      modelSettings = saved;
      delegation?.pump();
      if (workerChanged) {
        closeModelWorker();
        modelWorkerStatus = saved.listener ? 'Перезапустите LokalAI для запуска LAN-исполнителя' : 'Выключен';
      }
      return { ok: true, settings: saved, status: modelWorkerStatus, ...providerState() };
    } catch {
      return { ok: false, error: 'Не удалось сохранить настройки' };
    }
  });
  handle('app:ready', async () => {
    const cfg = config.getConfig();
    let history = [];
    try {
      if (store && currentConvId) history = safeHistory(store.listMessages(currentConvId));
    } catch (e) {
      history = [];
    }
    return {
      name: cfg.app.name,
      version: app.getVersion(),
      canInstallDocuments: process.platform === 'win32' && fs.existsSync(path.join(config.ROOT, 'installer', 'Runtime.ps1')),
      modelId: cfg.engine.modelId,
      contextSize: cfg.engine.contextSize,
      convId: currentConvId,
      remote: !!remoteConversation(currentConvId),
      resumable: !!currentConvId && !!loadAgentResume(currentConvId),
      remoteReadOnly: false,
      remoteChatUrl: remoteSettings.mode === 'client' ? remoteSettings.url : '',
      history,
      delegationEvents: delegationHistory(currentConvId),
      diagnostics: savedDiagnostics(currentConvId),
    };
  });

  handle('updates:state', (evt) => fromMainFrame(evt) ? updates.snapshot() : { ok: false });
  handle('updates:preferences', (evt, input) => {
    if (!fromMainFrame(evt)) return { ok: false };
    const cfg = config.getConfig();
    if (input) {
      if (!updateChannels.includes(input.channel) || !updateModes.includes(input.mode)) return { ok: false };
      if (['checking', 'downloading', 'preparing', 'waiting', 'installing'].includes(updates.snapshot().state)) return { ok: false, error: 'Дождитесь окончания операции обновления' };
      const previous = cfg.updates;
      cfg.updates = { channel: input.channel, mode: input.mode };
      try { config.saveConfig(); } catch (error) { cfg.updates = previous; throw error; }
    }
    return { ok: true, ...updatePreferences() };
  });
  handle('updates:check', (evt) => fromMainFrame(evt) ? checkPreferredUpdates() : { ok: false });
  handle('updates:installer', async (evt) => {
    const url = updates.snapshot().latest?.installer?.url;
    if (!fromMainFrame(evt) || !url) return { ok: false };
    await shell.openExternal(url);
    return { ok: true };
  });
  handle('updates:download', (evt) => fromMainFrame(evt) ? updates.start(false, false, true) : { ok: false });
  handle('updates:migrate', (evt) => fromMainFrame(evt) ? updates.migrateInstall() : { ok: false });
  handle('updates:apply', (evt, input) => {
    if (!fromMainFrame(evt)) return { ok: false };
    if (!input?.rollback && updates.snapshot().state !== 'downloaded') return updates.snapshot();
    return updates.start(input?.rollback === true, input?.defer === true);
  });

  handle('engine:status', async () => {
    const es = await engine.status();
    const ss = sup.readState();
    return {
      engine: { ...es, phase: enginePhase, busy: Boolean(currentAbort) },
      desired: ss.desired || 'off',
      managed: !!ss.managed,
      restarts: ss.restarts || 0,
      lastError: ss.lastError || null,
      lastReady: ss.lastReady || null,
    };
  });

  handle('engine:pull', async (evt, link) => {
    if (!fromMainFrame(evt)) return { ok: false };
    const settings = config.getConfig().engine;
    if (settings.backend !== 'ollama' || modelDownload || currentAbort || ollamaUpdating) return { ok: false, error: 'Загрузка модели уже идёт или Ollama недоступна' };
    modelDownload = new AbortController();
    try {
      const ollama = require('../core/ollama');
      const name = typeof link === 'string' ? ollama.huggingFaceModel(link) :
        link?.source === 'installed' ? (await ollama.tags(settings)).find((model) => model === link.input) :
          ollama.libraryModel(link?.input);
      if (!name) throw new Error('Модель уже отсутствует');
      if (link?.source === 'installed') {
        const answer = await workspace.confirm({
          type: 'question', title: 'Обновление модели', message: 'Повторно скачать модель ' + name + '?',
          buttons: ['Отмена', 'Обновить'], defaultId: 0, cancelId: 0, noLink: true,
        }, modelDownload.signal);
        if (answer.response !== 1 || currentAbort) return { ok: false, error: 'Обновление модели отменено' };
      }
      const pull = () => ollama.pull(settings, name, {
        signal: modelDownload.signal,
        onProgress: (progress) => publish('engine:pull-progress', progress),
      });
      const model = link?.source === 'installed' ? await telegramGate.gate(pull, { signal: modelDownload.signal, wait: 0 }) : await pull();
      return { ok: true, model };
    } catch (error) {
      return { ok: false, error: modelDownload.signal.aborted ? 'Загрузка отменена' : error.message };
    } finally {
      modelDownload = null;
    }
  });
  handle('engine:cancel-pull', (evt) => {
    if (fromMainFrame(evt)) modelDownload?.abort();
  });

  handle('engine:models-detail', async (evt) => {
    if (!fromMainFrame(evt) || config.getConfig().engine.backend !== 'ollama') return [];
    try { return await ollama.describeModels(config.getConfig().engine); }
    catch { return []; }
  });
  handle('engine:ollama-options', (evt, input) => {
    const settings = config.getConfig().engine;
    if (!fromMainFrame(evt) || !ollama.enabled(settings)) return { ok: false };
    if (typeof input?.structuredTools === 'boolean' && !currentAbort && !ollamaUpdating) {
      const previous = settings.structuredTools;
      settings.structuredTools = input.structuredTools;
      try { config.saveConfig(); } catch { settings.structuredTools = previous; throw new Error('Не удалось сохранить режим JSON'); }
    }
    return { ok: true, structuredTools: settings.structuredTools === true, updateMode: ollama.canUpdateDocker(settings) ? 'docker' : ollama.canUpdateNative(settings) ? 'native' : null };
  });
  handle('engine:update-ollama', async (evt) => {
    const settings = config.getConfig().engine;
    const dockerUpdate = ollama.canUpdateDocker(settings);
    if (!fromMainFrame(evt) || (!dockerUpdate && !ollama.canUpdateNative(settings)) ||
        currentAbort || modelDownload || providerTest || ollamaUpdating) {
      return { ok: false, error: 'Обновление Ollama недоступно. Проверьте установку и завершите активные задачи.' };
    }
    ollamaUpdating = true;
    try {
      const answer = await workspace.confirm({
        type: 'question', title: 'Обновление Ollama', message: dockerUpdate ? 'Обновить управляемый контейнер Ollama с сохранением тома моделей?' : 'Установить обновление нативной Ollama через WinGet?',
        buttons: ['Отмена', 'Обновить'], cancelId: 0, defaultId: 0, noLink: true,
      });
      if (answer.response !== 1) return { ok: false, error: 'Обновление отменено' };
      if (currentAbort || modelDownload || providerTest) return { ok: false, error: 'Сначала завершите активные задачи' };
      const result = await telegramGate.gate(() => dockerUpdate ? ollama.updateDocker(settings) : ollama.updateNative(settings), { wait: 0 });
      return { ok: true, result };
    } catch (error) {
      return { ok: false, error: error.message };
    } finally { ollamaUpdating = false; }
  });
  handle('engine:delete-model', async (evt, name) => {
    const settings = config.getConfig().engine;
    if (!fromMainFrame(evt) || currentAbort || modelDownload || ollamaUpdating || settings.backend !== 'ollama' ||
        typeof name !== 'string' || name === settings.modelId) return { ok: false, error: 'Сначала переключитесь на другую модель и завершите активные задачи' };
    const ollama = require('../core/ollama');
    if (!(await ollama.tags(settings)).includes(name)) return { ok: false, error: 'Модель уже отсутствует' };
    const answer = await workspace.confirm({
      type: 'warning', title: 'Удаление модели', message: 'Удалить модель ' + name + '?',
      buttons: ['Отмена', 'Удалить'], defaultId: 0, cancelId: 0, noLink: true,
    });
    if (answer.response !== 1 || currentAbort || modelDownload || ollamaUpdating || name === settings.modelId) return { ok: false, error: 'Удаление отменено' };
    try { await telegramGate.gate(() => ollama.removeModel(settings, name), { wait: 0 }); return { ok: true }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  handle('engine:model', async (evt, name) => {
    if (!fromMainFrame(evt) || currentAbort || ollamaUpdating || typeof name !== 'string') return { ok: false, error: 'Модель сейчас нельзя переключить' };
    const status = await engine.status();
    if (status.mode !== 'ollama' || !status.models.includes(name) || currentAbort || ollamaUpdating) {
      return { ok: false, error: 'Выберите модель, уже скачанную в Ollama' };
    }
    const settings = config.getConfig().engine;
    const previous = settings.modelId;
    try {
      settings.modelId = name;
      config.saveConfig();
      return { ok: true };
    } catch {
      settings.modelId = previous;
      return { ok: false, error: 'Не удалось сохранить модель' };
    }
  });

  handle('engine:gguf-state', (evt) => fromMainFrame(evt) ? { ok: true, selected: !!config.getConfig().engine.localGguf } : { ok: false });
  async function changeGguf(evt, restore) {
    const cfg = config.getConfig();
    const previous = cfg.engine;
    if (!fromMainFrame(evt) || currentAbort || modelDownload || ollamaUpdating || engineSwitching ||
        restore !== !!previous.localGguf || (restore && !previous.previousGgufEngine)) return { ok: false, error: 'Дождитесь окончания активных задач' };
    engineSwitching = true;
    try {
      let next;
      if (restore) next = previous.previousGgufEngine;
      else {
        const file = await dialog.showOpenDialog(win, { title: 'Выберите GGUF', properties: ['openFile'],
          filters: [{ name: 'GGUF', extensions: ['gguf'] }] });
        if (file.canceled) return { ok: false, cancelled: true };
        const server = await dialog.showOpenDialog(win, { title: 'Выберите установленный llama-server', properties: ['openFile'] });
        if (server.canceled) return { ok: false, cancelled: true };
        const helper = require('../core/local-gguf');
        const selection = helper.select(server.filePaths[0], file.filePaths[0]);
        next = { ...previous, localGguf: selection, previousGgufEngine: previous, previousGgufState: engine.readState(),
          backend: 'llama', autoStart: false, host: '127.0.0.1', port: helper.port, apiKey: '',
          contextSize: 4096, modelId: path.basename(selection.model, path.extname(selection.model)) };
      }
      await telegramGate.gate(async () => {
        if (currentAbort || modelDownload || ollamaUpdating) throw new Error('Дождитесь окончания активных задач');
        if (restore && !(await engine.stop()).stopped) throw new Error('Не удалось остановить импортированный llama-server');
        cfg.engine = next;
        try { config.saveConfig(); } catch (error) { cfg.engine = previous; throw error; }
        if (restore && previous.previousGgufState) engine.writeState(previous.previousGgufState);
      }, { wait: 0 });
      return { ok: true };
    } catch (error) { return { ok: false, error: error.message }; }
    finally { engineSwitching = false; }
  }
  handle('engine:gguf-select', (evt) => changeGguf(evt, false));
  handle('engine:gguf-restore', (evt) => changeGguf(evt, true));

  for (const action of ['start', 'stop', 'restart', 'check']) {
    handle('engine:' + action, (evt) => fromMainFrame(evt) ? controlEngine(action) : { ok: false });
  }
  handle('engine:auth-diagnostics', (evt) => fromMainFrame(evt) ?
    { ok: true, ...engineHttp.diagnostics() } : { ok: false });
  handle('engine:journal', async (evt) => {
    if (!fromMainFrame(evt)) return { ok: false };
    const mode = engine.currentMode();
    const file = path.join(config.ROOT, 'data', ['local', 'native-llama', 'native-ollama'].includes(mode) ? 'local-server.log' :
      mode === 'wsl' ? 'llama-server.log' : 'supervisor.log');
    let text = '';
    if (fs.existsSync(file)) {
      const fd = fs.openSync(file, 'r');
      try {
        const { size } = fs.fstatSync(fd);
        const bytes = Buffer.alloc(Math.min(size, 24000));
        fs.readSync(fd, bytes, 0, bytes.length, size - bytes.length);
        text = bytes.toString('utf8');
      } finally { fs.closeSync(fd); }
    }
    if (!text && mode === 'wsl') text = 'Журнал заполнится при запуске через LokalAI. Вывод вручную запущенного сервера остаётся в Ubuntu.';
    const cfg = config.getConfig();
    for (const key of new Set([cfg.engine.apiKey, cfg.engineProfiles?.legacy?.apiKey, engineHttp.current().apiKey])) {
      if (key) text = text.replaceAll(key, '[скрыто]');
    }
    return { ok: true, text: delegation?.redact(text) ?? text };
  });
  handle('engine:profiles', async (evt, input) => {
    if (!fromMainFrame(evt)) return { ok: false };
    let id;
    let imported;
    if (input) {
      if (currentAbort || runningProject || engineSwitching || ollamaUpdating || modelDownload) return { ok: false, error: 'Дождитесь окончания работы' };
      engineSwitching = true;
      try {
        await telegramGate.gate(async () => {
          const cfg = config.getConfig();
          let request = input;
          if (input.action === 'export') {
            const profile = Object.hasOwn(cfg.engineProfiles?.entries || {}, input.id) && cfg.engineProfiles.entries[input.id];
            if (!profile) throw new Error('Профиль отсутствует');
            const serialized = JSON.stringify({ format: 'lokalai-engine-profile', version: 1, profile: validateEngineProfile(profile) }, null, 2);
            const legacyKeys = [cfg.engineProfiles.legacy?.apiKey, cfg.engine.apiKey, engineCredentials.resolve({
              engine: { host: profile.host, profile, apiKey: '' }, engineProfiles: { ...cfg.engineProfiles, active: input.id },
            }).apiKey].filter(Boolean);
            if (legacyKeys.some((key) => [...(profile.args || []), ...Object.values(profile.env || {})]
                  .some((value) => value === key || (key.length >= 8 && value.includes(key)))) ||
                profile.args?.some((arg) => /^--?(?:api[-_]?key|token|password)(?:=|$)/i.test(arg))) {
              throw new Error('В args или env обнаружен ключ. Уберите его из экспортируемого профиля.');
            }
            const selected = await dialog.showSaveDialog(win, { title: 'Экспорт профиля без ключа', defaultPath: 'lokalai-profile.json',
              filters: [{ name: 'JSON', extensions: ['json'] }] });
            if (selected.canceled) return;
            fs.writeFileSync(selected.filePath, serialized + '\n');
            return;
          }
          if (input.action === 'import') {
            const selected = await dialog.showOpenDialog(win, { title: 'Импорт профиля запуска', properties: ['openFile'],
              filters: [{ name: 'JSON', extensions: ['json'] }] });
            if (selected.canceled) return;
            const fd = fs.openSync(selected.filePaths[0], 'r');
            try {
              if (!fs.fstatSync(fd).isFile()) throw new Error('Выберите обычный файл');
              const bytes = Buffer.alloc(512 * 1024 + 1);
              const length = fs.readSync(fd, bytes);
              if (length === bytes.length) throw new Error('Профиль превышает 512 КиБ');
              const document = JSON.parse(bytes.toString('utf8', 0, length).replace(/^\uFEFF/, ''));
              if (document?.format !== 'lokalai-engine-profile' || document.version !== 1) throw new Error('Неподдерживаемый формат профиля');
              imported = validateEngineProfile({ ...document.profile,
                keyRef: document.profile?.keyRef === 'profile' ? '' : document.profile?.keyRef });
              return;
            } finally { fs.closeSync(fd); }
          }
          if (input.action === 'import-profile') request = { action: 'import', profile: input.profile };
          const switches = request.action === 'select' || (request.action === 'delete' && request.id === cfg.engineProfiles?.active);
          const owned = switches && (await engine.status()).owned;
          if (config.getConfig() !== cfg) throw new Error('Конфигурация изменилась. Повторите действие.');
          const updated = profileStore.change(cfg, request, { owned });
          id = updated.id;
          cfg.engine = updated.engine;
          cfg.engineProfiles = updated.engineProfiles;
          try { config.saveConfig(); } catch (error) { config.resetConfig(); throw error; }
          engineHttp.retry(engineHttp.current());
        }, { wait: 0 });
      } catch (error) { return { ok: false, error: error.message }; }
      finally { engineSwitching = false; }
    }
    const cfg = config.getConfig();
    const active = cfg.engineProfiles?.active || '';
    const entries = cfg.engineProfiles?.entries || {};
    const appliedChanged = !!active && !profileStore.sameConfiguration(entries[active], cfg.engine.profile);
    return { ok: true, active, entries, appliedChanged, id, imported };
  });

  const chatSendHandler = async (payload, controller, convId, remoteSafe, routed, activity = workspace.turn(convId)) => {
    try {
      const lan = !routed && useRemoteChat(remoteSafe);
      const external = routed && routed.id !== 'local';
      const share = projectPermissions.canShare(convId);
      if ((lan || external) && !share) return { ok: false, code: 'ACCESS_DENIED', error: 'Передача истории проекта внешнему исполнителю запрещена', convId };
      const provider = lan ? remoteControl.clientProvider(remoteSettings) : routed || !share ? null : primaryProvider(remoteSafe);
      let reqMsgs = lan ? remoteControl.textMessages(payload.messages) : payload.messages || [];
      // 1) Сохраняем сообщение пользователя в историю (SQLite).
      let userText = '';
      for (let i = reqMsgs.length - 1; i >= 0; i--) {
        if (reqMsgs[i] && reqMsgs[i].role === 'user') {
          userText = String(reqMsgs[i].content || '');
          break;
        }
      }
      if (remoteSafe && store && userText) {
        reqMsgs = store.lastMessagesBefore(convId, Number.MAX_SAFE_INTEGER, 1000)
          .filter(({ role }) => role === 'user' || role === 'assistant')
          .map(({ role, content }) => ({ role, content }));
        reqMsgs.push({ role: 'user', content: userText });
      }
      if (store && convId) {
        const attachments = remoteSafe || lan ? [] : attachmentPreviews(payload.attachments);
        saveSubmission(convId, userText, payload.requestId, attachments);
        autoTitleConversation(convId, userText);
      }
      if (external) {
        if (!delegation) throw new Error('Внешние провайдеры недоступны');
        const started = Date.now();
        const event = activity.event('tool', { name: 'delegate.direct', provider: routed.id, state: 'running' });
        const model = modelSettings.providers.find(({ id }) => id === routed.id)?.model;
        const label = model ? routed.id + ' · ' + model : routed.id;
        let answer;
        try {
          answer = await delegation.direct(routed.id, routed.text, {
            signal: controller.signal, stream: true,
            onDelta: (delta, content) => publish('chat:delta', { delta, content, model: label }),
            onReasoningDelta: (delta, content) => publish('chat:reasoning', { delta, content, model: label }),
          });
          activity.event('tool', { id: event.seq, name: 'delegate.direct', provider: routed.id, state: 'done', ms: answer.timing.ms,
            result: 'Ответ получен' });
        } catch (error) {
          activity.event('tool', { id: event.seq, name: 'delegate.direct', provider: routed.id, state: controller.signal.aborted ? 'stopped' : 'error',
            ms: Date.now() - started, result: error.message });
          return { ok: false, error: error.message, aborted: controller.signal.aborted, convId, workspace: activity.snapshot() };
        }
        const work = activity.snapshot();
        if (store && convId) {
          store.addMessage(convId, { role: 'assistant', content: answer.content, reasoning: answer.reasoning, usage: answer.usage,
            meta: { kind: 'answer', model: label, timing: answer.timing, workspace: work } });
          store.touchConversation(convId);
        }
        return { ok: true, ...answer, model: label, convId, workspace: work };
      }
      if (routed) {
        const last = reqMsgs.findLastIndex((message) => message?.role === 'user');
        reqMsgs = reqMsgs.map((message, index) => index === last ? { ...message, content: routed.text } : message);
        userText = routed.text;
      }
      const conversationOnly = payload.projectQuestion || !payload.attachments?.length && requestRoute(userText, payload.intentKind) === 'chat';
      const cfg = config.getConfig();
      const profile = payload.level ?? payload.profile;
      const gen = generation.resolve(cfg, profile, provider ? providerContext(provider) : currentSlotContext, remoteSafe);
      const localOllama = !provider && ollama.enabled(cfg.engine);
      const caps = localOllama ? await ollama.capabilities(cfg.engine) : null;
      const nativeTools = !!provider || (!cfg.engine.localGguf && (!localOllama || caps?.tools === true));
      const allowStructured = localOllama && cfg.engine.structuredTools === true;
      const pictures = localOllama && !remoteSafe ? attachmentPreviews(payload.attachments) : [];
      const vision = pictures.length > 0 && caps?.vision === true;
      const agentEnabled = !!(!lan && !conversationOnly && toolRegistry && cfg.agent && cfg.agent.enabled !== false && userText &&
        !vision && (nativeTools || allowStructured));
      let modelNotice = !provider && cfg.engine.localGguf ?
        'Импортированный GGUF через llama.cpp работает в текстовом режиме.' : localOllama && !nativeTools && !allowStructured ?
        'Агентный режим недоступен для этой модели. Выберите модель с Tools в настройках. Продолжаем текстовый диалог.' :
        localOllama && !nativeTools && allowStructured ? 'Используется экспериментальный режим инструментов JSON.' : null;
      if (pictures.length && !vision) modelNotice = [modelNotice, 'Изображения не отправлены: поддержка Vision не подтверждена.'].filter(Boolean).join(' ');

      const modelLabel = provider?.model || cfg.engine.modelId;
      // 2) Сжатие контекста до запроса (ARCHITECTURE.md §4).
      //    Ошибка сжатия не должна ломать чат — откат на полный список.
      let msgs = reqMsgs;
      let compression = { did: false, before: 0, after: 0 };
      if (!lan && !agentEnabled && gen.compress) {
        try {
          const budget = gen.threshold;
          const existingSummary = store && convId ? store.getConversationSummary(convId) : null;
          const prepared = await compress.prepareMessages(reqMsgs, budget, {
            keepRecent: gen.keep, summaryTokens: gen.summary, preserveOnFailure: true,
            existingSummary: existingSummary || null,
            summarizer: makeSummarizer(controller.signal, activity, provider, gen),
          });
          msgs = prepared.messages;
          compression = { did: prepared.did, before: prepared.before, after: prepared.after };
          if (prepared.did && store && convId) {
            store.setConversationSummary(convId, prepared.summary || '');
          }
        } catch (e) {
          compression = { did: false, error: String((e && e.message) || e) };
        }
      }
      lastCompression = Object.assign({ at: Date.now() }, compression);
      if (compression.did) activity.legacyStep({ kind: 'compression', ...compression });
      // 3) Ответ.
      //    Агентный цикл (Phase 4, ARCHITECTURE.md §5), если собраны инструменты
      //    и включён config.agent.enabled; иначе обычный стриминг.
      if (agentEnabled) {
        // Агент сам добавляет текущий вопрос (prompt) — передаём историю без него.
        let splitAt = msgs.length;
        for (let i = msgs.length - 1; i >= 0; i--) {
          if (msgs[i] && msgs[i].role === 'user') {
            splitAt = i;
            break;
          }
        }
        const prompt = splitAt < msgs.length ? String((msgs[splitAt] && msgs[splitAt].content) || userText) : userText;
        const history = msgs.slice(0, splitAt);
        // Only a new executor may supersede a paused agent. Plain chat and
        // direct provider replies leave both checkpoint and SQLite owner intact.
        const execute = turn => {
          if (store && convId) deleteAgentResume(convId);
          return runAgentTurn({ convId, prompt, history, remoteSafe, provider, controller, activity:turn, profile, modelLabel });
        };
        const r = !projectOrchestration ? await execute(activity) : await trackedTurn(convId, null, execute);
        // Слияние: сжатие контекста ДО запроса (шаг 2) + сжатие внутри цикла.
        if (r && compression.did) {
          if (!r.compression) r.compression = { did: true, before: 0, after: 0 };
          r.compression.did = true;
          r.compression.before = Math.max(r.compression.before || 0, compression.before || 0);
          r.compression.after = Math.min(r.compression.after || compression.after || 0, compression.after || Infinity);
        }
        if (localOllama && nativeTools && (await ollama.capabilities(cfg.engine))?.tools === false) {
          modelNotice = allowStructured ? 'Ollama отклонила Tools. Использован режим JSON.' :
            'Ollama отклонила Tools. Ответ получен в текстовом режиме. Выберите совместимую модель для агентных задач.';
        }
        return { ...r, ...(modelNotice ? { modelNotice } : {}) };
      }
      // Обычный стриминг (агент выключен или инструменты не собраны).
      if (vision) {
        const lastUser = msgs.findLastIndex(({ role }) => role === 'user');
        msgs = msgs.map((message, index) => index === lastUser ? { ...message, content: [
          { type: 'text', text: String(message.content || '') },
          ...pictures.map(({ src }) => ({ type: 'image_url', image_url: { url: src } })),
        ] } : message);
      }
      const pending = new Map();
      let timer;
      function flush() {
        clearTimeout(timer);
        timer = null;
        for (const [channel, batch] of pending) publish(channel, batch);
        pending.clear();
      }
      function batch(channel, delta, content) {
        const previous = pending.get(channel);
        pending.set(channel, { delta: (previous?.delta || '') + delta, content, model: modelLabel });
        if (!timer) timer = setTimeout(flush, 50);
      }
      let result;
      let retries = 0;
      let loopStops = 0;
      let withoutThinking = false;
      const chatBudget = generation.allocate(gen,{engine:provider ? undefined : templateInfo?.outputLimit,
        requested:generation.initialOutput(gen,{goal:userText})});
      const sampling = lan ? { temperature: payload.temperature, maxTokens: payload.maxTokens } :
        {...generation.sampling(gen),maxTokens:chatBudget.output,reserveTokens:chatBudget.output,adaptive:true,budgetCaps:chatBudget.caps};
      try {
        for (;;) {
          result = await activity.modelCall((opts) => llm.chatStream(msgs, { ...opts, provider, contextBudget: gen.budget }), {
            ...retrySampling(sampling, retries),
            ...(withoutThinking ? { thinking: 'off' } : {}),
            ...(!lan && inference(generation.effort(gen,'chat',userText,sampling.maxTokens), provider, withoutThinking)),
            timeoutMs: lan ? 190000 : undefined,
            signal: controller.signal,
            onDelta: (delta, content) => batch('chat:delta', delta, content),
            onReasoningDelta: (delta, content) => batch('chat:reasoning', delta, content),
          });
          const reason = result.finishReason;
          const grow = !lan && reason==='length' && result.allocatedOutput < chatBudget.ceiling &&
            result.allocatedOutput === sampling.maxTokens && retries < gen.retries;
          if ((!grow && !['repetition','reasoning-limit'].includes(reason)) || controller.signal.aborted) break;
          if (grow) sampling.maxTokens = sampling.reserveTokens = Math.min(chatBudget.ceiling,result.allocatedOutput*2);
          if (reason === 'repetition') loopStops++;
          pending.clear();
          publish('workspace:draft', { convId, discard: true });
          if (retries >= gen.retries || (reason === 'reasoning-limit' && withoutThinking)) break;
          withoutThinking ||= grow || reason === 'reasoning-limit';
          retries++;
          activity.legacyStep({ kind: 'retry', step: retries + 1, attempt: retries, channel: result.loopChannel || 'reasoning',
            error: grow ? 'Увеличен бюджет ответа' : reason === 'repetition' ? 'Зацикливание генерации' : 'Достигнут лимит рассуждения' });
        }
      } finally {
        flush();
      }
      if (vision && (await ollama.capabilities(cfg.engine))?.vision === false) {
        modelNotice = 'Ollama отклонила изображения. Ответ получен только по тексту.';
      }
      const work = activity.snapshot();
      // 4) Сохраняем ответ ассистента (включая reasoning и usage).
      if (store && convId) {
        store.addMessage(convId, {
          role: 'assistant',
          content: result.content,
          reasoning: result.reasoning || null,
          usage: result.usage || null,
          meta: { kind: 'answer', model: modelLabel, timing: result.timing || null, aborted: !!result.aborted, workspace: work },
        });
        store.touchConversation(convId);
      }
      return {
        ok: !['repetition', 'reasoning-limit'].includes(result.finishReason),
        retries, loopStops, loopChannel: result.loopChannel,
        offerDelegation: !remoteSafe && !lan && result.finishReason === 'repetition' && loopStops > 1,
        stopReason: ['length', 'repetition', 'reasoning-limit'].includes(result.finishReason) ? result.finishReason : null,
        content: result.content,
        ...(modelNotice ? { modelNotice } : {}),
        reasoning: result.reasoning,
        usage: result.usage,
        timing: result.timing,
        model: modelLabel,
        convId,
        compression,
        aborted: !!result.aborted,
        workspace: work,
      };
    } catch (e) {
      if (controller.signal.aborted) return { ok: false, aborted: true, error: 'остановлено', convId };
      if ([engineHttp.code, 'INPUT_BUDGET'].includes(e.code)) return { ok: false, code: e.code, error: e.message, convId };
      const diagnostic = diagnose(e, e.phase || 'submission', { convId });
      return { ok: false, error: diagnostic.message, diagnostic, convId };
    }
  };

  handle('diagnostics:settings', async (evt, input) => {
    if (!fromMainFrame(evt)) return { ok: false };
    const cfg = config.getConfig();
    if (typeof input?.verbose === 'boolean') {
      const previous = cfg.diagnostics;
      cfg.diagnostics = { verbose: input.verbose };
      try { config.saveConfig(); } catch (error) { cfg.diagnostics = previous; throw error; }
    }
    if (input?.open === true) {
      const dir = diagnosticLog.directory();
      fs.mkdirSync(dir, { recursive: true });
      const error = await shell.openPath(dir);
      if (error) throw new Error(error);
    }
    return { ok: true, verbose: cfg.diagnostics?.verbose === true };
  });
  handle('diagnostics:record', (evt, input) => {
    if (!fromMainFrame(evt)) return { ok: false };
    const error = new Error('Renderer rejected operation');
    if (typeof input?.stack === 'string') error.stack = input.stack.slice(0, 8000);
    return { ok: true, diagnostic: diagnose(error, 'ipc') };
  });

  handle('project:settings', (evt, input) => {
    if (!fromMainFrame(evt)) return { ok: false };
    const cfg = config.getConfig();
    try {
      if (input != null) {
        const previous = cfg.orchestration;
        cfg.orchestration = orchestrationSettings({ ...previous, ...input });
        try { config.saveConfig(); } catch (error) { cfg.orchestration = previous; throw error; }
        if (!currentAbort && !remoteConversation(currentConvId)) {
          if (input.testCommand) projectOrchestration?.setIntegrationCommand(currentConvId, cfg.orchestration.testCommand);
          projectOrchestration?.setProgressLimits(currentConvId, input);
        }
      }
      return { ok: true, settings: readProjectSettings(), workspace: projectPermissions.get(projectPermissions.chat(currentConvId).active)?.root || 'Песочница',
        providers: modelSettings.providers.map(({ id }) => id) };
    } catch (error) {
      const diagnostic = diagnose(error, 'submission');
      return { ok: false, error: diagnostic.message, diagnostic };
    }
  });
  function snapshot(run) {
    const view = progressSnapshot(run);
    if (run?.id && !['done', 'cancelled', 'answered'].includes(run.status) &&
        (run.workspaceId ?? null) !== projectPermissions.chat(run.convId).active) {
      view.workspaceWarning = 'Выбрана другая папка. Для продолжения вернитесь к рабочей папке этого плана.';
    }
    return view;
  }

  handle('project:progress', (evt, input) => {
    if (!fromMainFrame(evt) || remoteConversation(currentConvId) || !projectOrchestration) return {};
    return {
      convId: currentConvId,
      current: snapshot(projectOrchestration.current(currentConvId)),
      background: input?.background ? (store?.listConversations() || [])
        .filter(({ id }) => !remoteConversation(id))
        .map(({ id }) => store.getOrchestration(id))
        .filter((run) => run?.config.mode === 'autonomous' && !['done', 'cancelled', 'answered'].includes(run.status))
        .map(run => snapshot(projectOrchestration.get(run.convId))) : [],
    };
  });
  handle('process:output', (evt, input) => {
    if (!fromMainFrame(evt) || remoteConversation(currentConvId)) return null;
    const jobs = require('../core/process-jobs').processJobs();
    if (jobs.describe(input?.id)?.convId !== currentConvId) return null;
    return jobs.output(input?.id, input?.stream, input?.offset);
  });
  handle('process:stop', (evt, input) => {
    if (!fromMainFrame(evt) || remoteConversation(currentConvId)) return false;
    const jobs = require('../core/process-jobs').processJobs();
    return jobs.describe(input?.id)?.convId === currentConvId && jobs.stop(input?.id);
  });
  handle('project:plan', (evt) => {
    if (!fromMainFrame(evt) || remoteConversation(currentConvId)) return { ok: false };
    const run = projectOrchestration?.get(currentConvId);
    let legacyRoot;
    if (run?.workspaceKind === 'sandbox' && !run.workspaceId) {
      try { legacyRoot = legacyFolder(run, sandboxRoot()); } catch { /* Missing or inaccessible. */ }
    }
    return { ok: true, run, legacyRoot, progress: snapshot(run), budget: run ? projectBudget(run) : null, active: runningProject?.convId === currentConvId };
  });
  handle('project:control', async (evt, input) => {
    const convId = currentConvId;
    if (!fromMainFrame(evt) || !projectOrchestration || !convId || remoteConversation(convId) || useRemoteChat(false)) return { ok: false };
    try {
      if (input?.expected) {
        const stopping = ['pause-project','pause','cancel-project'].includes(input.action) && runningProject?.convId === convId;
        projectOrchestration.checkCommand(convId, input.expected, stopping);
      }
      if (['pause-project', 'cancel-project'].includes(input?.action) && runningProject?.convId === convId) {
        if (input.action === 'cancel-project') runningProject.cancel = true;
        runningProject.controller.abort(Object.assign(new Error('Проект остановлен пользователем'), { code: 'PROJECT_CONTROL' }));
      } else if (input?.action === 'bind-sandbox') {
        if (currentAbort || runningProject) return { ok: false, error: 'Дождитесь остановки проекта' };
        bindLegacy(projectPermissions, store, projectOrchestration.get(convId), sandboxRoot(), input.root);
      } else if (input?.action === 'recheck') {
        if (currentAbort || runningProject) return { ok: false, error: 'Дождитесь остановки проекта' };
        const run = await projectOrchestration.recheck(convId);
        return { ok: true, progress: progressSnapshot(run), environment: discoverAndroid() };
      } else if (input?.action === 'resume') {
        const saved = projectOrchestration.get(convId);
        if (saved) {
          try { projectAccess(saved, projectPermissions).check('.', 'list'); }
          catch (error) { throw Object.assign(error, { phase: 'workspace' }); }
        }
        return await resumeProject(convId, saved);
      } else if (input?.action === 'increase-budget') {
        try { projectOrchestration.increaseBudget(convId, input.limit); }
        catch (error) { return { ok: false, error: error.message }; }
      } else if (input?.action === 'edit') {
        try { projectOrchestration.edit(convId, input.plan); }
        catch (error) {
          if (error.field) return { ok:false, error: require('../core/error-log').scrub(error.message).slice(0, 900) };
          throw error;
        }
      } else {
        projectOrchestration.modify(convId, input?.id, input?.action);
      }
      return { ok: true };
    } catch (error) {
      const diagnostic = diagnose(error, error?.phase || 'recovery', { convId });
      return { ok: false, error: diagnostic.message, diagnostic };
    }
  });

  handle('chat:send', async (evt, payload) => {
    if (!fromMainFrame(evt)) return { ok: false, error: 'Недоступно' };
    const list = payload?.messages;
    if (!Array.isArray(list) || list.length > 4096 || list.at(-1)?.role !== 'user') {
      return { ok: false, error: 'Запрос должен содержать сообщение пользователя и до 4096 сообщений истории' };
    }
    const invalid = textError(list.at(-1).content) || ipcError(payload);
    if (invalid) return { ok: false, error: invalid };
    if (browserChanging || remoteChanging || ollamaUpdating || engineSwitching) return { ok: false, error: 'Дождитесь применения настроек' };
    if (payload.projectId) {
      const convId = currentConvId;
      if (!convId || payload.convId !== convId || runningProject?.convId !== convId ||
          remoteConversation(convId) || useRemoteChat(false) || payload.attachments?.length) {
        return { ok: false, error: 'Этап уже остановлен. Отправьте сообщение в чат проекта.' };
      }
      try {
        const update = projectOrchestration.projectMessage(convId, list.at(-1).content, payload.requestId, payload.projectId);
        return { ok: true, content: update.receipt, recovered: update.duplicate };
      } catch (error) { return { ok: false, error: error.message }; }
    }
    if (currentAbort) return { ok: false, error: 'Локальный запрос уже выполняется' };
    const controller = new AbortController();
    const convId = currentConvId;
    currentAbort = controller;
    activeProjectTurn = convId;
    try {
      const remoteSafe = remoteConversation(convId);
      const last = Array.isArray(payload?.messages) ? payload.messages.findLast((message) => message?.role === 'user') : null;
      const routed = !remoteSafe && typeof last?.content === 'string' ? route(last.content.trimStart()) : null;
      if (routed && !routed.text.trim()) return { ok: false, error: 'Введите текст после @' + routed.id };
      if (routed && routed.id !== 'local' && (providerTest || payload.attachments?.length)) {
        return { ok: false, error: providerTest ? 'Дождитесь проверки провайдера' : 'Прямой запрос поддерживает только текст' };
      }
      const savedRun = !remoteSafe && projectOrchestration?.get(convId);
      if (payload?.requestId && (savedRun?.submissionId === payload.requestId || savedRun?.lastProjectRequest === payload.requestId) && savedRun.tasks.length) {
        return { ok: savedRun.status === 'done', projectPlan: true, recovered: true, convId, content: projectReport(savedRun) };
      }
      const preferences = readProjectSettings();
      const selectedEngine = config.getConfig().engine;
      const canPlan = async () => !selectedEngine.localGguf && (!ollama.enabled(selectedEngine) || selectedEngine.structuredTools === true ||
        (await ollama.capabilities(selectedEngine))?.tools === true);
      const localText = !remoteSafe && !routed && !useRemoteChat(remoteSafe) && typeof last?.content === 'string';
      const projectText = routed?.id === 'local' ? routed.text : last.content;
      const followup = (localText || routed?.id === 'local') && projectIntent(savedRun, projectText);
      if (followup && followup !== 'chat') {
        if (payload.attachments?.length) return { ok: false, error: 'Для уточнения проекта укажите путь к файлу в рабочей папке.' };
        projectAccess(savedRun, projectPermissions).check('.', 'list');
        if (followup === 'resume' && !await canPlan()) return { ok: false, error: 'Для продолжения выберите модель с поддержкой инструментов.' };
        const update = projectOrchestration.projectMessage(convId, projectText, payload.requestId, savedRun.id);
        if (update.duplicate) return { ok: true, recovered: true, convId, content: projectReport(update.run) };
        if (update.receipt) return { ok: true, convId, content: update.receipt };
        return await telegramGate.gate(() => projectRun(convId, controller,
          () => projectOrchestration.resume(convId, controller.signal)), { signal: controller.signal });
      }
      if (followup === 'chat') {
        return await telegramGate.gate(() => chatSendHandler({ ...payload, projectQuestion: true },
          controller, convId, remoteSafe, routed), { signal: controller.signal });
      }
      if (localText || routed?.id === 'local') checkProjectSubmission(savedRun);
      if (localText && !payload.attachments?.length && chatIntent(last.content) === 'resume' && loadAgentResume(convId, remoteSafe)) {
        return await telegramGate.gate(() => continueAgent(convId, controller, last.content, payload.requestId),
          { signal: controller.signal });
      }
      if (!payload?.projectFallback && localText &&
          shouldPlan(preferences.mode, last.content, payload?.intentKind) && await canPlan()) {
        const taskId = typeof payload.requestId === 'string' && /^[a-f0-9-]{36}$/i.test(payload.requestId)
          ? payload.requestId : randomUUID();
        try {
          return await telegramGate.gate(() => projectFromChat(convId, last, controller, preferences, payload, taskId), { signal: controller.signal });
        } catch (error) {
          if (controller.signal.aborted) return { ok: false, aborted: true, convId };
          const diagnostic = diagnose(error, error?.phase || 'submission', { convId, taskId });
          return { ok: false, convId, error: diagnostic.message, diagnostic, canRetry: error?.phase !== 'started' && error.code !== 'PROJECT_PLAN_EXISTS' };
        }
      }
      if (localText && payload.projectFallback && savedRun?.status === 'error' && !savedRun.tasks.length &&
          savedRun.goal === last.content && savedRun.planningAttempts?.length) {
        return await telegramGate.gate(() => fallbackAgent(savedRun, controller, payload, last), { signal: controller.signal });
      }
      const handle = () => chatSendHandler(payload, controller, convId, remoteSafe, routed);
      const r = (routed ? routed.id !== 'local' : useRemoteChat(remoteSafe)) ? await handle() : await telegramGate.gate(handle, { signal: controller.signal });
      lastChatResult = r; // Phase 4: --agent-verify читает результат на main-стороне
      return r;
    } catch (e) {
      if (controller.signal.aborted) return { ok: false, aborted: true, convId };
      const diagnostic = diagnose(e, e?.phase || 'submission', { convId });
      return { ok: false, convId, error: diagnostic.message, diagnostic };
    } finally {
      activeProjectTurn = null;
      if (currentAbort === controller) currentAbort = null;
    }
  });

  ipcMain.on('chat:abort', () => {
    if (currentAbort) currentAbort.abort();
  });

  // ---------- диалоги / память / задачи / loop-guard (SQLite) ----------
  handle('conversations:list', () => {
    return { current: currentConvId, items: ipcConversationsItems() };
  });
  handle('conversations:open', (evt, id) => {
    if (!store) return { current: currentConvId, messages: [] };
    const conv = store.getConversation(id);
    if (!conv) return { current: currentConvId, messages: [] };
    currentConvId = id;
    if (loopGuard) loopGuard.reset();
    const remote = !!remoteConversation(id);
    return { current: id, messages: safeHistory(store.listMessages(id)), remote, resumable: !!loadAgentResume(id, remote),
      delegationEvents: delegationHistory(id), diagnostics: savedDiagnostics(id) };
  });
  handle('conversations:new', () => {
    if (!store) return { current: currentConvId, items: [] };
    currentConvId = store.createConversation();
    if (loopGuard) loopGuard.reset();
    return { current: currentConvId, items: ipcConversationsItems() };
  });
  handle('conversations:title', (evt, p) => {
    if (!store || !p || !p.id) return { ok: false, items: [] };
    store.setConversationTitle(p.id, p.title || 'Новый диалог');
    return { ok: true, items: ipcConversationsItems() };
  });
  handle('conversations:delete', (evt, id) => {
    if (!Number.isSafeInteger(id) || id <= 0) return { ok:false };
    if (runningProject?.convId === id || activeProjectTurn === id) return { ok: false, error: 'Сначала остановите проект' };
    if (!store) return { ok: false, current: currentConvId, items: [] };
    store.deleteConversation(id);
    deleteAgentResume(id, false);
    if (currentConvId === id) {
      const rest = store.listConversations();
      currentConvId = rest.length ? rest[0].id : store.createConversation();
    }
    return { ok: true, current: currentConvId, items: ipcConversationsItems() };
  });
  handle('tasks:list', () => (store ? store.listTasks() : []));
  handle('tasks:create', (evt, p) => (store ? store.createTask(p || {}) : null));
  handle('tasks:update', (evt, p) => (store && p && p.id != null ? store.updateTask(p.id, p) : null));
  handle('tasks:delete', (evt, id) => {
    if (store) store.deleteTask(id);
    return { ok: true };
  });
  handle('memory:list', (evt, p) => {
    if (!store) return [];
    const query = p && p.query ? p.query : null;
    return query ? store.searchMemory(query, 10) : store.listMemory(10);
  });
  handle('memory:add', (evt, p) => {
    if (!store || !p || !p.text) return null;
    return store.addMemory(p.kind || 'fact', p.text, p.importance || 1);
  });
  handle('memory:delete', (evt, id) => {
    if (store) store.deleteMemory(id);
    return { ok: true };
  });
  // Защита от зацикливания агентного цикла (использует Phase 4: инструменты).
  handle('loop:check', (evt, p) => {
    if (!loopGuard) return { ok: false, reason: 'no-guard', step: 0, total: 0 };
    return loopGuard.check(p && p.action, p ? p.result : undefined);
  });
  handle('loop:reset', () => {
    if (loopGuard) loopGuard.reset();
    return { ok: true };
  });
  // Продолжение агентной задачи после остановки по лимиту/loop-guard.
  // Считывает контрольную точку SQLite или файл предыдущей версии и
  // запускает агентный цикл с той же историей (новое окно лимита шагов).
  async function continueAgent(convId, controller, text, requestId) {
    const remoteSafe = remoteConversation(convId);
    const settings = config.getConfig().engine;
    const provider = projectPermissions.canShare(convId) ? primaryProvider(remoteSafe) : null;
    if (!provider && (settings.localGguf || (ollama.enabled(settings) && !settings.structuredTools &&
        (await ollama.capabilities(settings))?.tools !== true))) {
      return { ok: false, error: 'Для продолжения выберите модель с Tools или включите режим JSON', convId };
    }
    const state = loadAgentResume(convId, remoteSafe);
    if (!state || !Array.isArray(state.history) || state.history.length === 0) {
      return { ok: false, error: 'нет сохранённого состояния задачи', convId };
    }
    const owner = state.projectId ? projectOrchestration?.get(convId) : store?.getAgentRun?.(convId);
    if (state.runtimeId && (state.runtimeId !== owner?.id || !['paused','error'].includes(owner.status))) {
      return { ok:false, error:'Контрольная точка принадлежит другой задаче. Проверьте текущий план.', convId };
    }
    if ((state.workspaceId ?? null) !== projectPermissions.chat(convId).active) {
      return { ok: false, error: 'Откройте прежний проект, чтобы продолжить задачу', convId };
    }
    if (store && convId) saveSubmission(convId, text, requestId);
    const prompt =
      'Продолжи выполнение задания с места остановки (причина: ' +
      (state.reason || 'max-steps') +
      '). Не повторяй уже выполненные шаги; доделай задание и дай краткий итог.';
    const execute = (activity, run) => {
      const projectFallback = state.projectId ? projectAccess(run, projectPermissions) : undefined;
      projectFallback?.check('.', 'list');
      return runAgentTurn({ convId, prompt, history: state.history, remoteSafe, controller, activity,
        projectId: state.projectId, projectFallback, provider: projectFallback ? null : provider,
        profile: state.profile, delegationCount: state.providerRequests || 0, restoredStrategy: state.strategyState });
    };
    return !projectOrchestration ? execute() : trackedTurn(convId, state.projectId, execute, true);
  }
  handle('agent:continue', async () => {
    if (browserChanging || remoteChanging || ollamaUpdating || engineSwitching) return { ok: false, error: 'Дождитесь применения настроек' };
    const convId = currentConvId;
    if (useRemoteChat(remoteConversation(convId))) return { ok: false, error: 'Remote control поддерживает текстовый чат', convId };
    if (currentAbort) return { ok: false, error: 'Локальный запрос уже выполняется', convId };
    const plan = !remoteConversation(convId) && projectOrchestration?.get(convId);
    if (plan && projectIntent(plan, 'Продолжи')) {
      try {
        projectAccess(plan, projectPermissions).check('.', 'list');
        return await resumeProject(convId, plan);
      } catch (error) {
        const diagnostic = diagnose(error, 'recovery', { convId });
        return { ok: false, error: diagnostic.message, diagnostic, convId };
      }
    }
    const controller = new AbortController();
    currentAbort = controller;
    activeProjectTurn = convId;
    try {
      const r = await telegramGate.gate(() => continueAgent(convId, controller, '⟳ Продолжить выполнение'), { signal: controller.signal });
      lastChatResult = r;
      return r;
    } catch (e) {
      if (!controller.signal.aborted) {
        try {
          errorlog.logError('agent-continue', e, { convId });
        } catch (e2) {
          /* журнал не должен ломать ход */
        }
      }
      return { ok: false, aborted: controller.signal.aborted, error: controller.signal.aborted ? 'остановлено' : 'Очередь или проверка безопасности недоступна', convId };
    } finally {
      activeProjectTurn = null;
      if (currentAbort === controller) currentAbort = null;
    }
  });
  handle('compression:status', () => lastCompression);

  handle('emergency:stop', emergencyStop);

  handle('app:quit', () => {
    quit();
    return { ok: true };
  });
  handle('win:minimize', () => {
    if (win) win.minimize();
    return { ok: true };
  });
  handle('win:close', () => {
    if (win) win.hide();
    return { ok: true };
  });
}
// ---------- окно и трей ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 860,
    minHeight: 560,
    show: false,
    backgroundColor: '#101418',
    title: 'LokalAI',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  voiceService.attachWindow(win, publish);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.once('ready-to-show', () => win.show());
  // «Закрыть» = скрыть в трей (если мы не выходим по-настоящему)
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      if (windowSettings(config.getConfig().window).close === 'exit') quit();
      else win.hide();
    }
  });
}

function applyWindowSettings(settings) {
  nativeTheme.themeSource = settings.theme;
  if (process.platform === 'win32') {
    app.setLoginItemSettings({ openAtLogin: settings.autoStart, path: process.execPath,
      ...(process.defaultApp ? { args: [config.ROOT] } : {}) });
  }
}

function createTray() {
  const icon = nativeImage.createFromBuffer(makeSolidPng(32, [76, 195, 128, 255]));
  if (icon.isEmpty()) console.error('[lokalai] иконка трея пуста');
  tray = new Tray(icon);
  tray.setToolTip('LokalAI — локальный ИИ-ассистент');
  updateTrayMenu('…');
}

let lastTrayStatus = '';
function updateTrayMenu(statusText) {
  if (!tray) return;
  const trayKey = JSON.stringify([statusText, voiceService.isActive(), Boolean(runningProject || currentAbort)]);
  if (trayKey === lastTrayStatus) return;
  lastTrayStatus = trayKey;
  const template = [
    { label: 'Открыть LokalAI', click: () => { if (win) { win.show(); win.focus(); } } },
    { label: 'Статус: ' + statusText, enabled: false },
    { type: 'separator' },
    { label: 'Запустить модель', click: () => { void controlEngine('start'); } },
    { label: 'Остановить модель', click: () => { void controlEngine('stop'); } },
    { label: 'Перезапустить модель', click: () => { void controlEngine('restart'); } },
    { label: 'Проверить соединение', click: async () => {
      const result = await controlEngine('check');
      if (win) void dialog.showMessageBox(win, { message: result.ok ? 'Модель готова' : result.error });
    } },
    { type: 'separator' },
    { label: voiceService.isActive() ? 'Выключить микрофон' : 'Включить микрофон', click: () => publish('voice:command', 'toggle') },
    { label: 'Активные задачи', click: () => { if (win) { win.show(); win.focus(); publish('voice:command', 'tasks'); } } },
    { label: 'Приостановить агента', enabled: Boolean(runningProject || currentAbort), click: () => {
      if (runningProject) runningProject.controller.abort();
      else currentAbort?.abort();
    } },
    { label: 'Экстренный стоп', click: () => {
      const result = emergencyStop();
      if (!result.ok) console.error(result.error);
    } },
    { type: 'separator' },
    { label: 'Выход', click: () => quit() },
  ];
  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function quit() {
  quitting = true;
  app.quit();
}

// ---------- мониторинг: пушим снапшот раз в секунду ----------
function startMonitorLoop() {
  const sampleHost = createHostSampler();
  const slotContext = createContextProbe((supported, info) => { nativeReasoningBudget = supported; templateInfo = info; });
  let busy = false;
  setInterval(async () => {
    if (busy) return; // предыдущий снапшот ещё в пути (nvidia-smi может тормозить)
    busy = true;
    try {
      const host = sampleHost();
      // Во время активных модельных ходов/агента снижаем частоту дорогих
      // проверок: engine.status() — 1–2 HTTP-запроса, nvidia-smi — spawn.
      const snap = await monitor.snapshot({ minIntervalMs: currentAbort ? 3000 : 1200 });
      snap.host = host;
      currentSlotContext = snap.engine ? slotContext(snap.engine) : null;
      if (snap.engine) snap.engine.slotContext = currentSlotContext;
      if (snap.engine?.modelLoaded && !engineSwitching && !snap.cached) engineRecovered();
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send('monitor:tick', { ...snap, engine: { ...snap.engine, phase: enginePhase, busy: Boolean(currentAbort) } });
      }
      const eng = snap.engine || {};
      const statusText = eng.running ? (eng.modelLoaded ? 'модель загружена' : 'сервер работает') : 'выключен';
      updateTrayMenu(statusText);
    } catch (e) {
      /* ignore */
    } finally {
      busy = false;
    }
  }, 1000);
}

function engineRecovered() {
  const state = sup.readState();
  if (state.lastError && !state.starting) sup.writeState({ ...state, lastError: null, lastReady: Date.now(), restarts: 0 });
  if (enginePhase === 'Ошибка') {
    enginePhase = null;
    publish('engine:phase', null);
  }
}

// ---------- автозапуск модели (config.engine.autoStart) ----------
function engineModelError(status) {
  if (status.modelMismatch) return 'API ответил, но модель «' + status.modelMismatch + '» отсутствует. ' +
    (status.models.length ? 'Модели сервера: ' + status.models.join(', ') + '. ' : '') +
    'Укажите точный идентификатор в профиле либо оставьте поле пустым и примените профиль.';
  return status.running ? 'Сервер отвечает. Проверьте идентификатор модели.' : 'Модель не ответила. Проверьте журнал.';
}

async function controlEngine(action) {
  function phase(value) {
    enginePhase = value;
    publish('engine:phase', value);
  }
  if (action === 'check') {
    try {
      const status = await engine.status({ retryAuth: true });
      if (status.modelLoaded && !engineSwitching) engineRecovered();
      return { ok: status.modelLoaded, status, code: status.code, error: status.error || (status.modelLoaded ? undefined : engineModelError(status)) };
    } catch { return { ok: false, error: 'API двигателя недоступен' }; }
  }
  if (engineSwitching || currentAbort || runningProject || ollamaUpdating || modelDownload) {
    return { ok: false, error: 'Дождитесь окончания задачи или приостановите её с сохранением контрольной точки' };
  }
  engineSwitching = true;
  phase('Проверка окружения');
  try {
    return await telegramGate.gate(async () => {
      const state = sup.readState();
      if (action === 'restart') {
        const status = await engine.status();
        if (status.code) { phase(null); return { ok: false, status, code: status.code, error: status.error }; }
      }
      if (action !== 'start') {
        phase('Остановка');
        sup.writeState({ ...state, desired: 'off', starting: false });
        const result = await engine.stop();
        if (!result.stopped) {
          const endpoint = config.getConfig().engine;
          if (await engine.portOpen(endpoint.host, endpoint.port)) {
            throw new Error('Остановка не подтверждена. Внешний процесс завершите через его собственный интерфейс.');
          }
        }
        if (action === 'stop') { phase(null); return { ok: true, status: await engine.status() }; }
      }
      phase('Запуск движка · ожидание готовности API');
      const result = await engine.start();
      const status = result.status;
      if (status?.code) {
        if (result.started) sup.writeState({ ...state, desired: 'on', managed: true, lastError: status.error });
        phase(null);
        return { ok: false, status, code: status.code, error: status.error };
      }
      if (!status?.modelLoaded) {
        phase(null);
        return { ok: false, status, error: engineModelError(status || {}) };
      }
      sup.writeState({ ...sup.readState(), desired: 'on', managed: status.mode === 'wsl' ? status.owned === true : result.started === true, restarts: 0, lastError: null, lastReady: Date.now() });
      phase(null);
      return { ok: true, status, reused: result.reused };
    }, { wait: 0 });
  } catch (error) {
    phase('Ошибка');
    return { ok: false, error: String(error.message || error).slice(0, 900), status: await engine.status().catch(() => undefined) };
  } finally { engineSwitching = false; }
}

async function autoStartEngine() {
  const cfg = config.getConfig();
  if (!cfg.engine || !cfg.engine.autoStart) return;
  try {
    const st = await engine.status();
    if (st.code) return;
    if (st.running && st.modelLoaded) {
      engineRecovered();
      console.log('[lokalai] движок уже работает');
      return;
    }
    console.log('[lokalai] запрашиваю запуск движка (autoStart)');
    await controlEngine('start');
  } catch (e) {
    console.error('[lokalai] autoStart error:', e);
  }
}

// ---------- SQLite: история диалогов, память, задачи ----------
function diagnose(error, phase, { convId = currentConvId, taskId, level = 'ERROR', failure } = {}) {
  const report = { ...diagnosticReport(error, phase, { convId, taskId }), ...failure };
  const { response, ...summary } = report;
  diagnosticLog.write(level, summary);
  if (level === 'ERROR' && error instanceof Error && typeof error.stack === 'string') {
    // Preserve local stack locations, omitting the arbitrary error message and response body.
    const localError = new Error(report.message);
    const frames = error.stack.split('\n').filter((line) =>
      /^    at .{1,1000}:\d+:\d+\)?$/.test(line) &&
      (line.includes(config.ROOT + path.sep) || /node:internal\/[\w./-]+:\d+:\d+\)?$/.test(line)));
    localError.stack = [report.exception + ': ' + report.message, ...frames].join('\n');
    errorlog.logError('diagnostics', localError, { id: report.id, phase: report.phase });
  }
  if (convId && store) {
    try { store.addMessage(convId, { role: 'system', content: '', meta: { kind: 'diagnostic', report } }); }
    catch (failure) { diagnosticLog.write('ERROR', diagnosticReport(failure, 'database', { convId, taskId: report.taskId })); }
  }
  publish('diagnostics:recorded', report);
  return report;
}

function savedDiagnostics(convId) {
  try {
    const persisted = store?.diagnostics(convId) || [];
    const fallback = diagnosticLog.recent().filter((entry) => entry.convId === (convId ?? null));
    return [...new Map([...fallback, ...persisted].map((entry) => [entry.id, entry])).values()]
      .sort((a, b) => a.at - b.at).slice(-50);
  } catch (error) { return [diagnose(error, 'database', { convId })]; }
}

function readProjectSettings() {
  try {
    const policy = orchestrationSettings(config.getConfig().orchestration);
    // The old chat-only selector no longer suppresses planning.
    if (policy.mode === 'agent') policy.mode = 'auto';
    return policy;
  }
  catch { return orchestrationSettings(); }
}

function projectReport(run) {
  if (!run.tasks.length) {
    const status = run.status === 'cancelled' ? 'Планирование отменено.' :
      run.status === 'paused' ? 'Планирование приостановлено.' : 'План проекта не сформирован. Этапы не запускались.';
    return [status, run.planningAttempts?.at(-1)?.error || run.diagnostic?.message, 'Подробности в панели «План проекта».'].filter(Boolean).join('\n');
  }
  const done = run.tasks.filter((task) => task.status === 'done');
  const issue = run.tasks.find((task) => task.status === 'blocked' || task.status === 'paused');
  const heading = run.status === 'done' ? 'Проверены все этапы проекта.' :
    run.stopReason === 'time-limit' ? 'Достигнут лимит времени. Состояние сохранено в панели «План проекта».' :
    'Состояние сохранено в панели «План проекта».';
  const lines = done.map((task) => '- ' + task.title + (task.result?.changedFiles?.length ? ' · ' + task.result.changedFiles.join(', ') : ''));
  for (const task of run.tasks.filter(task => task.status === 'skipped')) {
    lines.push('- ' + task.title + ' · исследование пропущено. Альтернатива: ' + task.optionalResearch);
  }
  const detail = run.integration?.error || (issue?.error ? issue.title + ' · ' + issue.error : run.diagnostic?.message);
  const { completed, total } = progressSnapshot(run);
  const summary = total ? 'Завершено ' + completed + ' из ' + total + ' этапов.' : 'Основные этапы ещё не выполнены.';
  return [heading, summary, ...lines,
    typeof detail === 'string' ? detail : detail?.error].filter(Boolean).join('\n');
}

function trackedTurn(convId, projectId, execute, continuing = false) {
  return projectOrchestration.agentTurn(convId, projectId, (run, save, checkpoint) =>
    execute({ ...workspace.turn(convId, agentObserver(run, save)), checkpoint, actions: { owner:run, save } }, run), continuing);
}

async function fallbackAgent(run, controller, payload, last) {
  const { convId } = run;
  if (remoteConversation(convId)) return { ok: false, error: 'Доступ к рабочей директории изменился', convId };
  const scope = projectAccess(run, projectPermissions);
  scope.check('.', 'list');
  const prompt = last.content + (run.constraints ? '\nОграничения проекта: ' + run.constraints : '');
  const result = await trackedTurn(convId, run.id, activity => runAgentTurn({ convId, prompt,
    history: payload.messages.slice(0, payload.messages.lastIndexOf(last)), activity, projectId: run.id,
    provider: null, controller, profile: payload.level ?? payload.profile, projectFallback: scope }));
  return { ...result, projectPlan: true, projectFallback: true };
}

async function projectRun(convId, controller, execute, fallback) {
  const status = { convId, controller, cancel: false };
  runningProject = status;
  try {
    let run = await execute();
    if (status.cancel) {
      projectOrchestration.modify(convId, null, 'cancel-project');
      run = projectOrchestration.get(convId);
    }
    if (fallback && run.status === 'error' && run.diagnostic?.code !== 'PROJECT_BUDGET' &&
        !run.tasks.length && run.planningAttempts?.length && !controller.signal.aborted) {
      const result = await fallback(run);
      if (status.cancel) projectOrchestration.modify(convId, null, 'cancel-project');
      return result;
    }
    const content = projectReport(run);
    diagnosticLog.write('INFO', { component: 'Task Orchestrator', phase: 'completion', taskId: run.id, convId, reason: run.status });
    const diagnostic = run.diagnostic || run.tasks.find((task) => task.status === 'blocked')?.diagnostic;
    store?.addMessage(convId, { role: 'assistant', content });
    store?.touchConversation(convId);
    return { ok: run.config.mode === 'autonomous' ? run.status === 'done' : run.tasks.length > 0 && !['error', 'blocked', 'cancelled'].includes(run.status),
      aborted: controller.signal.aborted, content, convId, projectPlan: true,
      ...(run.stopReason === 'time-limit' ? { error: 'Достигнут лимит времени. План можно продолжить.' } : {}),
      ...(diagnostic ? { diagnostic, error: diagnostic.message, canRetry: !run.tasks.length } : {}) };
  } finally {
    if (runningProject === status) runningProject = null;
    publish('project:changed', { convId });
  }
}

function saveSubmission(convId, text, requestId, attachments = []) {
  const id = typeof requestId === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(requestId) ? requestId : null;
  if (!id || !store.hasSubmission(convId, id)) {
    store.addMessage(convId, { role: 'user', content: text, meta: { requestId: id, attachments } });
  }
}

async function resumeProject(convId, expected) {
  if (ollamaUpdating || engineSwitching) return { ok: false, error: 'Дождитесь обновления Ollama' };
  const engine = config.getConfig().engine;
  if (engine.localGguf || (ollama.enabled(engine) && !engine.structuredTools && (await ollama.capabilities(engine))?.tools !== true)) {
    return { ok: false, error: 'Выберите модель с поддержкой Tools или включите экспериментальный режим JSON' };
  }
  if (currentAbort) throw new Error('Локальный запрос уже выполняется');
  const controller = new AbortController();
  currentAbort = controller;
  activeProjectTurn = convId;
  try {
    return await telegramGate.gate(() => projectRun(convId, controller, () => {
      const current = projectOrchestration.checkCommand(convId, expected);
      // Explicit continuation follows the same retry transition as the chat.
      // Startup recovery never grants another attempt to a blocked stage.
      if (expected && projectIntent(current, 'Продолжи') === 'resume') {
        projectOrchestration.projectMessage(convId, 'Продолжи', randomUUID(), current.id);
      }
      return projectOrchestration.resume(convId, controller.signal);
    }), { signal: controller.signal });
  } finally {
    activeProjectTurn = null;
    if (currentAbort === controller) currentAbort = null;
  }
}

async function restoreBackgroundProject() {
  if (!store || !projectOrchestration || useRemoteChat(false)) return;
  const candidate = store.listConversations().map(({ id }) => store.getOrchestration(id))
    .find((run) => run?.config.mode === 'autonomous' && run.backgroundActive && run.tasks.length &&
      ['running', 'paused'].includes(run.status));
  if (!candidate || remoteConversation(candidate.convId)) return;
  for (let attempt = 0; attempt < 12 && !quitting; attempt++) {
    if (engineHttp.failure(engineHttp.current())) return;
    if (candidate.backgroundDeadlineAt <= Date.now() || await llm.health()) {
      if (currentAbort || quitting || useRemoteChat(false)) return;
      const run = projectOrchestration.get(candidate.convId);
      if (!run?.backgroundActive || run.id !== candidate.id || run.status !== 'paused') return;
      projectAccess(run, projectPermissions).check('.', 'list');
      await resumeProject(run.convId);
      return;
    }
    await require('node:timers/promises').setTimeout(5000, undefined, { ref: false });
  }
}

function checkProjectSubmission(previous) {
  if (previous?.tasks.length && !['done', 'cancelled'].includes(previous.status)) {
    throw Object.assign(new Error('Предыдущий план уже сохранён'), {
      code: 'PROJECT_PLAN_EXISTS', operation: 'project.submit',
    });
  }
}

async function projectFromChat(convId, last, controller, preferences, payload, taskId) {
  if (!store || !convId || !projectOrchestration) throw Object.assign(new Error('SQLite unavailable'), { phase: 'database' });
  checkProjectSubmission(projectOrchestration.get(convId));
  try { saveSubmission(convId, last.content, payload.requestId, attachmentPreviews(payload.attachments)); }
  catch (error) { throw Object.assign(error, { phase: 'database' }); }
  let workspaceId = projectPermissions.chat(convId).active;
  const workspaceKind = workspaceId ? 'external' : 'sandbox';
  let scope;
  try {
    if (!workspaceId && specification(last.content, payload.intentKind).development) {
      workspaceId = newProject(projectPermissions, convId, sandboxRoot());
    }
    scope = projectAccess({ convId, workspaceId, workspaceKind, project: preferences.project }, projectPermissions);
    scope.check('.', 'list');
  } catch (error) { throw Object.assign(error, { phase: 'workspace' }); }
  diagnosticLog.write('INFO', { component: 'Task Orchestrator', phase: 'submission', taskId, convId });
  const externalAllowed = preferences.mode !== 'autonomous' && projectPermissions.canShare(convId) &&
    modelSettings.role === 'coordinator' && modelSettings.autoDelegate;
  const external = externalAllowed ? modelSettings.providers : [];
  const plannerUnavailable = preferences.planner === 'local' || external.some(({ id }) => id === preferences.planner) ? null :
    preferences.mode === 'autonomous' ? 'autonomous-consent' : !projectPermissions.canShare(convId) ? 'project-sharing' :
    !externalAllowed ? 'delegation-disabled' : 'provider-unavailable';
  const options = { ...preferences, project: '', planner: plannerUnavailable ? 'local' : preferences.planner, parallel: Math.min(preferences.parallel, modelSettings.maxConcurrentTasks || 1) };
  autoTitleConversation(convId, last.content);
  deleteAgentResume(convId);
  return projectRun(convId, controller, async () => {
    const run = await projectOrchestration.start({ convId, taskId, submissionId: payload.requestId, goal: last.content, intentKind: payload.intentKind, constraints: preferences.constraints,
      config: options, plannerUnavailable, plannerRequested: preferences.planner, providers: external.map(({ id }) => id), signal: controller.signal, workspaceId, workspaceKind, root: scope.root,
      level: generation.levelOf(payload.level ?? payload.profile, generation.read(config.getConfig()).level) });
    return run.tasks.length && (options.autoContinue || options.mode === 'autonomous') && !controller.signal.aborted
      ? projectOrchestration.resume(convId, controller.signal).catch((error) => { throw Object.assign(error, { phase: error.phase || 'started' }); }) : run;
  }, preferences.mode === 'auto' ? run => fallbackAgent(run, controller, payload, last) : undefined);
}

function initDb() {
  try {
    const cfg = config.getConfig();
    const file = config.resolvePath(cfg.paths && cfg.paths.sqlite);
    store = db.createStore(file);
    projectOrchestration = createProjectOrchestration({
      store, confirmProject: workspace.confirm, workspacePermissions: projectPermissions, toolMode: workspace.mode, providers: () => modelSettings, context: () => currentSlotContext, reasoningSupport: () => nativeReasoningBudget, templateInfo: () => templateInfo,
      changed: (convId) => publish('project:changed', { convId }),
      failure: (error, phase, run) => diagnose(error, phase, { convId: run.convId, taskId: run.id }),
      redact(value) {
        let safe = delegation?.redact(value) ?? value;
        const cfg = config.getConfig();
        for (const key of [cfg.engine.apiKey, cfg.engineProfiles?.legacy?.apiKey, engineHttp.current().apiKey]) {
          if (key) safe = safe.replaceAll(key, '[скрыто]');
        }
        return safe;
      },
      tools: (convId, registry, signal, scope, unattended, observe) => workspace.turn(convId, observe).tools(registry, signal, scope?.id ? scope : undefined, projectPermissions.hasProjects(), true, unattended, scope?.sandbox),
      model: {
        advisor: (convId, signal, used, approve, nativeTools, budget) => delegation?.turn(String(convId), signal, used, approve, nativeTools, budget)
          .tools.find(tool => tool.name === 'delegate.ask'),
        providerReady: (id) => delegation?.providers().find((provider) => provider.id === id)?.ready ?? false,
        local: (messages, options) => llm.chatStream(messages, { ...options, timeoutMs: 120000 }),
        async external(convId, provider, text, signal, used, budget) {
          const turn = delegationTools(convId, signal, used);
          const ask = turn.tools.find(({ name }) => name === 'delegate.ask');
          if (!ask) throw new Error('Делегирование отключено');
          // Keep the existing tool policies and confirmation for planning, while allowing a full specification.
          const registry = createRegistry().register({ ...ask, run: ({ provider, text }) => turn.plan(provider, text, budget) });
          const result = await workspace.turn(convId).tools(registry, signal).call('delegate.ask', { provider, text });
          if (!result.ok) throw Object.assign(new Error(result.error), { code: result.code });
          return result.result;
        },
      },
    });
    const convs = store.listConversations();
    currentConvId = convs.length ? convs[0].id : store.createConversation();
    loopGuard = loopguard.createLoopGuard((cfg.safety || {}));
    const pending = store.listPending();
    if (pending.length) {
      console.log('[lokalai] восстановлено незавершённых задач: ' + pending.map((t) => t.title).join(', '));
    }
    console.log('[lokalai] база: ' + file + ' (диалог #' + currentConvId + ')');
  } catch (e) {
    diagnose(e, 'database');
    store = null;
    currentConvId = null;
  }
}

// ---------- инструменты + MCP (Phase 4, ARCHITECTURE.md §5, §8) ----------
// Базовые инструменты (fs/terminal/browser/project) + серверы из config.mcp.servers.
// Ошибка одного MCP-сервера не мешает остальным (addMcpTools изолирует сбои).
async function initTools() {
  try { sandboxRoot({ initialize: true, manager: projectPermissions }); }
  catch (error) { diagnose(error, 'workspace', { level: 'WARN' }); }
  try {
    const cfg = config.getConfig();
    const reg = toolsIndex.buildTools(cfg, {
      taskData: dialogueTaskData,
      async approveUpload(action, details, signal) {
        const payload = JSON.stringify(details, null, 2);
        if (payload.length > 6000) return false;
        const answer = await workspace.confirm({
          type: 'warning',
          title: action === 'send' ? 'Отправка вложений Telegram' : 'Доступ сайта к локальным файлам',
          message: action === 'send' ? 'Отправить вложения?' : 'Передать файлы открытой странице?',
          detail: payload, buttons: ['Отклонить', 'Подтвердить'], defaultId: 0, cancelId: 0, noLink: true,
        }, signal);
        return answer.response === 1;
      },
      getBrowserSession: () => browserSettings, protect: projectPermissions.protect, hasProjects: projectPermissions.hasProjects });
    closeMcp = await toolsIndex.addMcpTools(
      reg,
      (cfg.mcp && cfg.mcp.servers) || [],
      (m) => console.log('[mcp] ' + m)
    );
    toolRegistry = reg;
    console.log('[lokalai] инструменты: ' + (reg.names ? reg.names().join(', ') : '—'));
  } catch (e) {
    console.error('[lokalai] tools init error:', e);
    toolRegistry = null;
  }
}

function closeTools() {
  const close = async (handler) => { try { await handler?.(); } catch { /* Continue shutdown. */ } };
  const registry = toolRegistry;
  const closing = Promise.all([close(closeMcp), close(registry ? () => registry.close() : null)]);
  closeMcp = null;
  toolRegistry = null;
  return closing;
}

// ---------- smoke-тест ----------
function runSmoke() {
  win.webContents.once('did-finish-load', async () => {
    const fail = (msg) => {
      console.error('SMOKE FAIL:', msg);
      app.exit(1);
    };
    try {
      const title = await win.webContents.executeJavaScript('document.title');
      const apiType = await win.webContents.executeJavaScript('typeof window.api');
      const snap = await monitor.snapshot();
      const es = await engine.status();
      console.log('SMOKE title=' + title);
      console.log('SMOKE api=' + apiType);
      console.log('SMOKE gpu=' + JSON.stringify(snap.gpu));
      console.log('SMOKE engine=' + JSON.stringify(es));
      if (title !== 'LokalAI') return fail('title: ' + title);
      if (apiType !== 'object') return fail('window.api не выложен');
      if (!snap || typeof snap.ts !== 'number') return fail('monitor.snapshot');
      if (!es || typeof es.running !== 'boolean') return fail('engine.status');
      if (CHAT_SMOKE) {
        await win.webContents.executeJavaScript(
          "window.api.on('chat:delta', (batch) => { window.__lastDelta = batch.content; });"
        );
        // Полный путь чата: renderer -> preload (IPC) -> llm.chatStream -> реальный сервер.
        const res = await win.webContents.executeJavaScript(
          "window.api.invoke('chat:send', { messages: [{ role: 'user', content: 'Ответь ровно одним словом: да' }], temperature: 0, maxTokens: 512 })"
        );
        console.log('SMOKE chat=' + JSON.stringify(res));
        if (!res || !res.ok) return fail('chat: ' + (res && res.error ? res.error : 'нет ответа'));
        if (!res.content || !res.content.trim()) return fail('chat: пустой ответ');
        const lastDelta = await win.webContents.executeJavaScript('window.__lastDelta || ""');
        console.log('SMOKE stream.delta.len=' + lastDelta.length);
        if (!lastDelta) return fail('streaming: chat:delta не пришли');
      }
      console.log('SMOKE OK');
      app.exit(0);
    } catch (e) {
      fail(String(e));
    }
  });
}

// Чистое закрытие БД перед app.exit (app.exit не вызывает will-quit).
function uiStoreClose() {
  try {
    if (store) store.close();
  } catch (e) {
    /* ignore */
  }
}

// ---------- headless UI-проверка: electron . --ui-verify ----------
// Полный прогон живого UI (настоящее окно, настоящий IPC, настоящая модель):
// создание диалога, задачи (в т.ч. восстановленные), память, чат со
// стримингом, «Стоп» посреди стрима, переключение и удаление диалогов,
// отсутствие ошибок консоли renderer. В конце пишет
// data/ui-verify-restore.json для второй команды --ui-verify-restore.
function runUiVerify() {
  const UV_CHAT = 'Проверка: ответь одним словом: да';
  const UV_LONG = 'Напиши очень длинное подробное эссе о котах, не меньше 500 слов';
  const UV_MEM = 'UI-проверка: факт для памяти';
  const UV_TASK = 'UI-проверка: задача';
  const RESTORE_FILE = path.join(config.ROOT, 'data', 'ui-verify-restore.json');

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const uvJs = (expr) => win.webContents.executeJavaScript(expr);
  async function uvWait(condExpr, ms) {
    const t0 = Date.now();
    let lastErr = null;
    while (Date.now() - t0 < ms) {
      try {
        if (await uvJs(condExpr)) return true;
      } catch (e) {
        lastErr = e; // страница в процессе — ждём дальше
      }
      await sleep(300);
    }
    if (lastErr) console.log('debug uvWait: ' + String(lastErr && lastErr.message ? lastErr.message : lastErr));
    return false;
  }
  let checks = 0;
  function uvOk(cond, msg) {
    checks++;
    console.log((cond ? 'ok   - ' : 'FAIL - ') + msg);
    if (!cond) throw new Error('check failed: ' + msg);
  }
  const consoleErrors = [];
  win.webContents.on('console-message', (event, level, message) => {
    let m, lv;
    if (typeof level === 'number') {
      lv = level;
      m = String(message || '');
    } else if (event && typeof event.message === 'string') {
      lv = event.level != null ? event.level : 1;
      m = event.message;
    } else {
      return;
    }
    if (m.indexOf('favicon') < 0) console.log('[renderer] ' + m);
    if (lv >= 3 && m.indexOf('favicon') < 0) consoleErrors.push(m);
  });

  // Чистое завершение: закрываем окно и БД (app.exit не вызывает will-quit),
  // чтобы не было «Object has been destroyed» после прогона.
  const uvFinish = (code) => {
    try {
      if (win && !win.isDestroyed()) win.close();
    } catch (e) {
      /* ignore */
    }
    uiStoreClose();
    app.exit(code);
  };
  win.webContents.once('did-fail-load', (e, errorCode, errorDescription) => {
    if (e && e.isMainFrame === false) return; // подресурс, не главное окно
    console.error('UI-VERIFY FAIL: did-fail-load ' + errorCode + ' ' + String(errorDescription));
    uvFinish(1);
  });

  win.webContents.once('did-finish-load', async () => {
    try {
      const deadline = Date.now() + 240000;
      const guard = () => {
        if (Date.now() > deadline) throw new Error('общий таймаут (240 с)');
      };
      const expTitle = UV_CHAT.replace(/\s+/g, ' ').trim().slice(0, 40);

      // 0) Очистка тестовых остатков ранее прерванных прогонов.
      store.listMemory(500).filter((m) => m.text === UV_MEM).forEach((m) => store.deleteMemory(m.id));
      store.listTasks().filter((t) => t.title === UV_TASK).forEach((t) => store.deleteTask(t.id));
      store.listConversations().filter((c) => c.title === expTitle).forEach((c) => store.deleteConversation(c.id));

      // 1) app:ready: sidebar с диалогами отрисован.
      guard();
      uvOk(await uvWait("document.querySelectorAll('#conv-list .item').length > 0", 15000), 'sidebar: список диалогов отрисован');

      // 2) Новый диалог (кнопка в UI).
      const convsBefore = store.listConversations().length;
      await uvJs("document.querySelector('#btn-conv-new').click()");
      await sleep(500);
      const testConv = store.listConversations()[0];
      uvOk(!!testConv && store.listConversations().length === convsBefore + 1, 'диалог: создан кнопкой');
      uvOk(
        await uvWait("var m = document.querySelector('#messages .msg'); !!m && m.textContent.indexOf('Новый диалог') >= 0", 5000),
        'диалог: окно сброшено (приветствие)'
      );

      // 3) Задачи: in_progress → done → удалить (список + бейджи).
      const tid = store.createTask({ title: UV_TASK, status: 'in_progress' });
      await uvJs('window.refreshTasks()');
      uvOk(await uvWait("var b = document.querySelector('#tasks-list .item.st-in_progress .badge'); !!b && b.textContent === 'выполняется'", 5000), 'задачи: бейдж «выполняется»');
      store.updateTask(tid, { status: 'done' });
      await uvJs('window.refreshTasks()');
      uvOk(await uvWait("var b = document.querySelector('#tasks-list .item.st-done .badge'); !!b && b.textContent === 'готово'", 5000), 'задачи: бейдж «готово»');
      store.deleteTask(tid);
      await uvJs('window.refreshTasks()');
      uvOk(await uvWait("!document.querySelector('#tasks-list .item')", 5000), 'задачи: удалена из списка');

      // 4) Память: добавление через UI → сохранение в SQLite → удаление.
      await uvJs("document.querySelector('#mem-input').value = " + JSON.stringify(UV_MEM) + ";");
      await uvJs('window.addMemory()');
      const memFound = await uvWait(
        "Array.from(document.querySelectorAll('#memory-list .item .txt')).some((el) => el.textContent === " + JSON.stringify(UV_MEM) + ')',
        5000
      );
      if (!memFound) {
        try {
          console.log('debug #memory-list:', await uvJs("document.querySelector('#memory-list').innerHTML"));
        } catch (e) {
          /* ignore */
        }
      }
      uvOk(memFound, 'память: отрисована в списке');
      const memRows = store.listMemory(500).filter((m) => m.text === UV_MEM);
      uvOk(memRows.length > 0, 'память: сохранена в SQLite');
      memRows.forEach((m) => store.deleteMemory(m.id));
      await uvJs('window.refreshMemory()');
      uvOk(await uvWait("Array.from(document.querySelectorAll('#memory-list .item .txt')).every((el) => el.textContent !== " + JSON.stringify(UV_MEM) + ')', 5000), 'память: удалена из списка');

      // 5) Чат: полный цикл с реальным стримингом.
      guard();
      const aBefore = await uvJs("document.querySelectorAll('#messages .msg.assistant').length");
      await uvJs("document.querySelector('#input').value = " + JSON.stringify(UV_CHAT) + ";");
      await win.webContents.executeJavaScript('window.send()'); // резолвится по завершении хода
      uvOk((await uvJs('window.__lastDelta || ""')) !== '', 'чат: стриминг шёл (chat:delta пришли)');
      uvOk((await uvJs("document.querySelectorAll('#messages .msg.user').length")) === 1, 'чат: сообщение пользователя в окне');
      uvOk((await uvJs("document.querySelectorAll('#messages .msg.assistant').length")) === aBefore + 1, 'чат: ровно один новый ответ ассистента');
      const a1 = await uvJs("Array.from(document.querySelectorAll('#messages .msg.assistant')).pop().textContent");
      uvOk(typeof a1 === 'string' && a1.trim().length > 0, 'чат: ответ не пустой');
      const meta1 = await uvJs("document.querySelector('#chat-meta').textContent");
      uvOk(meta1 !== 'Генерация…' && meta1 !== 'Думает…', 'чат: статус не застрял после ответа');
      uvOk(store.getConversation(testConv.id).title === expTitle, 'чат: автозаголовок диалога вычислен');
      uvOk(
        (await uvJs("Array.from(document.querySelectorAll('#conv-list .item .txt')).some((el) => el.textContent === " + JSON.stringify(expTitle) + ')')) === true,
        'чат: заголовок виден в sidebar'
      );
      const db1 = store.listMessages(testConv.id);
      uvOk(db1.length === 2 && db1[0].role === 'user' && db1[0].content === UV_CHAT && db1[1].role === 'assistant' && db1[1].content.length > 0, 'чат: история сохранена в SQLite (2 сообщения)');
      const comp1 = await uvJs("window.api.invoke('compression:status')");
      uvOk(!!comp1 && typeof comp1.did === 'boolean' && comp1.did === false, 'сжатие: статус доступен по IPC (пока не сжималось)');

      // 6) «Стоп»: длинный ответ, отмена посреди стрима.
      guard();
      await uvJs('window.__lastDelta = "";');
      await uvJs("document.querySelector('#input').value = " + JSON.stringify(UV_LONG) + ";");
      const sendP = win.webContents.executeJavaScript('window.send()');
      uvOk(await uvWait("document.querySelector('#btn-abort').disabled === false", 90000), 'стоп: ход активен (кнопка «Стоп» доступна)');
      uvOk(await uvWait("window.__lastDelta && window.__lastDelta.length > 0", 60000), 'стоп: стриминг идёт');
      await uvJs("document.querySelector('#btn-abort').click()");
      try {
        await sendP;
      } catch (e) {
        uvOk(false, 'стоп: send() упал: ' + String(e));
      }
      uvOk(await uvWait("document.querySelector('#chat-meta').textContent === 'Остановлено'", 5000), 'стоп: статус «Остановлено»');
      uvOk((await uvJs("document.querySelectorAll('#messages .msg.assistant').length")) === aBefore + 2, 'стоп: дублей ответа нет (ровно +1 к предыдущему)');
      uvOk((await uvJs("document.querySelector('#btn-send').disabled === false")) === true, 'стоп: кнопка отправки снова активна');

      // 7) Переключение диалогов и возврат.
      const others = store.listConversations().filter((c) => c.id !== testConv.id);
      if (others.length) {
        const otherId = others[others.length - 1].id;
        await uvJs('window.openConversation(' + otherId + ')');
        const nOther = await uvJs("document.querySelectorAll('#messages .msg').length");
        uvOk(nOther === store.listMessages(otherId).length, 'переключение: история другого диалога отрисована (' + nOther + ')');
        await uvJs('window.openConversation(' + testConv.id + ')');
        uvOk((await uvJs("document.querySelectorAll('#messages .msg.user').length")) === 2, 'переключение: возврат в текущий диалог (2 вопроса)');
      }

      // 8) Удаление диалогов.
      // 8a) неактивный — кнопкой ✕ в sidebar.
      const tmpId = store.createConversation();
      await uvJs('window.openConversation(' + testConv.id + ')');
      await uvJs('window.refreshConversations()');
      const firstTxt = await uvJs("document.querySelector('#conv-list .item .txt').textContent");
      const nConvs = store.listConversations().length;
      uvOk(!!store.getConversation(tmpId) && firstTxt === 'Новый диалог', 'удаление: новый диалог — первый в списке');
      await uvJs("document.querySelector('#conv-list .item .del').click()");
      uvOk((await uvWait("document.querySelectorAll('#conv-list .item').length === " + (nConvs - 1), 5000)) && store.getConversation(tmpId) === null, 'удаление: диалог удалён из списка');
      uvOk(store.getConversation(testConv.id) !== null, 'удаление: текущий диалог не затронут');
      // 8b) активный — через IPC (current переключается на следующий).
      const tmp2 = store.createConversation();
      currentConvId = tmp2; // имитируем «текущий»
      const rDel = await uvJs('window.api.invoke("conversations:delete", ' + tmp2 + ')');
      uvOk(!!rDel && rDel.ok && currentConvId === testConv.id && store.getConversation(tmp2) === null, 'удаление: при удалении текущего current переключается на следующий');
      await uvJs('window.api.invoke("conversations:open", ' + testConv.id + ')');

      // 9) Инфо для проверки восстановления (вторая команда).
      const info = { convId: testConv.id, title: expTitle, chatText: UV_CHAT, longText: UV_LONG };
      fs.writeFileSync(RESTORE_FILE, JSON.stringify(info, null, 2));

      // 10) Ошибок консоли renderer нет.
      uvOk(consoleErrors.length === 0, 'консоль: ошибок renderer нет' + (consoleErrors.length ? ' — ' + consoleErrors.join(' | ') : ''));

      console.log('UI-VERIFY OK (' + checks + ' checks)');
      uvFinish(0);
    } catch (e) {
      console.error('UI-VERIFY FAIL:', e && e.stack ? e.stack : e);
      uvFinish(1);
    }
  });
}

// ---------- проверка после перезапуска: electron . --ui-verify-restore ----------
// Читает data/ui-verify-restore.json (записывает --ui-verify) и проверяет,
// что диалог и все сообщения (включая обрванный ответ) восстановлены из SQLite.
function runUiVerifyRestore() {
  const infoFile = path.join(config.ROOT, 'data', 'ui-verify-restore.json');
  let failed = null;
  const ok = (cond, msg) => {
    if (cond) console.log('ok   - ' + msg);
    else if (!failed) {
      failed = msg;
      console.error('FAIL - ' + msg);
    }
  };
  try {
    const info = JSON.parse(fs.readFileSync(infoFile, 'utf8'));
    const conv = store.getConversation(info.convId);
    ok(!!conv, 'перезапуск: диалог восстановлен');
    if (conv) ok(conv.title === info.title, 'перезапуск: заголовок сохранён');
    const msgs = store.listMessages(info.convId);
    ok(msgs.length >= 4, 'перезапуск: восстановлены все сообщения (' + msgs.length + ')');
    const users = msgs.filter((m) => m.role === 'user');
    ok(users.some((m) => m.content === info.chatText), 'перезапуск: первый вопрос восстановлен');
    ok(users.some((m) => m.content === info.longText), 'перезапуск: второй (прерванный) вопрос восстановлен');
    const answers = msgs.filter((m) => m.role === 'assistant');
    ok(answers.length >= 2 && !!answers[0] && !!answers[0].content && answers[0].content.length > 0, 'перезапуск: ответы восстановлены');
    ok(answers.some((m) => m.meta && m.meta.aborted === true), 'перезапуск: обрванный ответ помечен aborted');
    ok(!!currentConvId, 'перезапуск: текущий диалог задан');
    if (!failed) {
      store.deleteConversation(info.convId); // убираем тестовый диалог
      try {
        fs.unlinkSync(infoFile);
      } catch (e) {
        /* ignore */
      }
      console.log('UI-RESTORE OK');
      uiStoreClose();
      app.exit(0);
    } else {
      console.error('UI-RESTORE FAIL');
      uiStoreClose();
      app.exit(1);
    }
  } catch (e) {
    console.error('UI-RESTORE FAIL:', e && e.stack ? e.stack : e);
    uiStoreClose();
    app.exit(1);
  }
}

// ---------- live-проверка агента (Phase 4): electron . --agent-verify ----------
// Полный прогон агентного цикла с реальной моделью и реальными инструментами:
// fs (создание/чтение файла), terminal (безопасная команда), browser
// (публичная страница), многошаговая задача, экстренный стоп, loop-guard
// (повторяющиеся вызовы), сжатие контекста во время агентного хода.
// Файловые операции — только в песочнице data/projects/agent-verify,
// браузер — изолированный профиль data/browser. Движок не запускаем
// и не останавливаем (проверка — на уже готовом сервере).
// В конце пишет data/agent-verify-restore.json для --agent-verify-restore.
function runAgentVerify() {
  const cfg = config.getConfig();
  const AV_REL = 'agent-verify'; // директория внутри песочницы (относительные пути инструментов)
  const AV_ABS = path.join(config.resolvePath('data/projects'), AV_REL);
  const RESTORE_FILE = path.join(config.ROOT, 'data', 'agent-verify-restore.json');
  const CONV_MAIN = 'Агент-проверка: основной';
  const CONV_COMP = 'Агент-проверка: сжатие';
  const TOKEN = 'lokalai-live-' + Math.random().toString(16).slice(2, 8);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const avJs = (expr) => win.webContents.executeJavaScript(expr);
  async function avWait(condExpr, ms) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try {
        if (await avJs(condExpr)) return true;
      } catch (e) {
        /* страница в процессе — ждём дальше */
      }
      await sleep(300);
    }
    return false;
  }
  let checks = 0;
  function avOk(cond, msg) {
    checks++;
    console.log((cond ? 'ok   - ' : 'FAIL - ') + msg);
    if (!cond) throw new Error('check failed: ' + msg);
  }
  const consoleErrors = [];
  win.webContents.on('console-message', (event, level, message) => {
    let m, lv;
    if (typeof level === 'number') {
      lv = level;
      m = String(message || '');
    } else if (event && typeof event.message === 'string') {
      lv = event.level != null ? event.level : 1;
      m = event.message;
    } else {
      return;
    }
    if (m.indexOf('favicon') < 0) console.log('[renderer] ' + m);
    if (lv >= 3 && m.indexOf('favicon') < 0) consoleErrors.push(m);
  });
  const avFinish = (code) => {
    try {
      if (win && !win.isDestroyed()) win.close();
    } catch (e) {
      /* ignore */
    }
    uiStoreClose();
    app.exit(code);
  };
  win.webContents.once('did-fail-load', (e, errorCode, errorDescription) => {
    if (e && e.isMainFrame === false) return;
    console.error('AGENT-VERIFY FAIL: did-fail-load ' + errorCode + ' ' + String(errorDescription));
    avFinish(1);
  });
  win.webContents.once('did-finish-load', async () => {
    const tStart = Date.now();
    try {
      const deadline = Date.now() + 900000; // 15 минут (реальная модель + инструменты)
      const guard = () => {
        if (Date.now() > deadline) throw new Error('общий таймаут (15 мин)');
      };

      // 0) Предпосылки и очистка остатков прерванных прогонов.
      guard();
      const es = await engine.status();
      avOk(!!es && es.running === true && es.modelLoaded === true, 'движок: работает, модель загружена (не трогаем)');
      avOk(!!toolRegistry, 'инструменты: реестр собран');
      avOk(!!loopGuard, 'loop-guard: создан');
      try {
        fs.rmSync(AV_ABS, { recursive: true, force: true });
      } catch (e) {
        /* ignore */
      }
      try {
        fs.rmSync(path.join(config.ROOT, 'data', 'browser'), { recursive: true, force: true }); // изолированный профиль
      } catch (e) {
        /* ignore */
      }
      store
        .listConversations()
        .filter((c) => c.title === CONV_MAIN || c.title === CONV_COMP)
        .forEach((c) => store.deleteConversation(c.id));
      try {
        fs.unlinkSync(RESTORE_FILE);
      } catch (e) {
        /* ignore */
      }
      fs.mkdirSync(AV_ABS, { recursive: true });

      // Контроль целостности страницы (send/input должны существовать).
      // Результат хода ловим на main-стороне (lastChatResult) — window.api
      // в contextBridge не перезаписывается, а window.send() сам ничего не возвращает.
      await avJs("({ sendIsFn: typeof window.send === 'function', hasInput: !!document.querySelector('#input') })");

      const newConv = (title) => {
        const id = store.createConversation();
        store.setConversationTitle(id, title);
        return id;
      };
      async function openConv(id) {
        await avJs('window.openConversation(' + id + ')');
        await avJs('window.refreshConversations()');
        await sleep(300);
      }
      async function ask(text) {
        guard();
        lastChatResult = null;
        await avJs("document.querySelector('#input').value = " + JSON.stringify(text) + ';');
        await avJs('window.send()'); // резолвится по завершении хода
        const r = lastChatResult;
        if (!r) {
          // Диагностика: ход дошёл до main? (res=null)
          const diag = await avJs(
            "({ inputLen: (document.querySelector('#input').value || '').length, sendIsFn: typeof window.send === 'function' })"
          );
          console.log('ask: diag ' + JSON.stringify(diag));
        }
        return r;
      }
      // Компактный JSON результата хода — для диагностики в логе сценария.
      const resInfo = (r) => {
        try {
          if (!r) return 'res=null';
          const a = r.agent || {};
          return JSON.stringify({
            ok: r.ok, aborted: r.aborted, error: r.error, reason: a.reason,
            steps: a.steps, content: r.content ? String(r.content).slice(0, 200) : undefined,
          });
        } catch (e) { return 'res=unserializable'; }
      };

      const dbMsgs = (id) => store.listMessages(id);
      const lastAssistant = (id) => {
        const m = dbMsgs(id);
        for (let i = m.length - 1; i >= 0; i--) if (m[i].role === 'assistant') return m[i];
        return null;
      };

      const mainConv = newConv(CONV_MAIN);
      await openConv(mainConv);

      // S1: fs — создание и чтение файла в песочнице.
      guard();
      console.log('== S1: fs — создание/чтение файла ==');
      let res = await ask(
        'Файл ' +
          AV_REL +
          '/hello.txt: создай этот файл с точным содержимым OK-42 (инструмент fs.write), затем прочитай его инструментом fs.read и сообщи содержимое.'
      );
      avOk(!!res && res.ok === true, 'S1: ход завершён ok ' + resInfo(res));
      const stepsA = (res && res.agent && res.agent.steps) || [];
      avOk(stepsA.some((s) => s.kind === 'tool' && s.name === 'fs.write'), 'S1: шаг fs.write в логе агента');
      avOk(stepsA.some((s) => s.kind === 'tool' && s.name === 'fs.read'), 'S1: шаг fs.read в логе агента');
      avOk(!!res && res.agent && res.agent.reason === 'done' && res.agent.llmCalls >= 2, 'S1: reason=done, LLM-вызовов >= 2');
      const helloPath = path.join(AV_ABS, 'hello.txt');
      const helloTxt = fs.existsSync(helloPath) ? fs.readFileSync(helloPath, 'utf8') : '';
      avOk(helloTxt.indexOf('OK-42') >= 0, 'S1: файл создан в песочнице (содержимое OK-42)');
      const laA = lastAssistant(mainConv);
      avOk(
        !!laA && laA.meta && laA.meta.kind === 'agent' && laA.meta.agent && laA.meta.agent.reason === 'done' && laA.meta.agent.llmCalls >= 2,
        'S1: SQLite: meta.kind=agent, reason=done, llmCalls'
      );
      avOk(
        !!laA && laA.meta && laA.meta.agent && Array.isArray(laA.meta.agent.steps) && laA.meta.agent.steps.length > 0,
        'S1: SQLite: шаги инструментов записаны в meta'
      );
      avOk(!!res && !!res.usage && (res.usage.total_tokens > 0 || res.usage.prompt_tokens > 0), 'S1: usage накоплен по всем LLM-вызовам');

      // S2: terminal — безопасная команда.
      guard();
      console.log('== S2: terminal — безопасная команда ==');
      res = await ask('Выполни в терминале (инструмент terminal.run) команду: echo ' + TOKEN + '. Сообщи вывод команды дословно.');
      avOk(!!res && res.ok === true && res.agent && res.agent.reason === 'done', 'S2: ход завершён ok ' + resInfo(res));
      avOk(
        ((res && res.agent && res.agent.steps) || []).some((s) => s.kind === 'tool' && s.name === 'terminal.run'),
        'S2: шаг terminal.run в логе агента'
      );
      const laB = lastAssistant(mainConv);
      avOk(!!laB && laB.content.indexOf(TOKEN) >= 0, 'S2: вывод команды в ответе (' + TOKEN + ')');

      // S3: browser — публичная веб-страница (изолированный профиль).
      guard();
      console.log('== S3: browser — публичная страница ==');
      res = await ask(
        'Открой страницу https://example.com инструментом browser.goto. Затем инструментом browser.eval выполни document.querySelector("h1").textContent и сообщи полученный текст заголовка.'
      );
      avOk(!!res && res.ok === true && res.agent && res.agent.reason === 'done', 'S3: ход завершён ok ' + resInfo(res));
      avOk(((res && res.agent && res.agent.steps) || []).some((s) => s.kind === 'tool' && s.name === 'browser.goto'), 'S3: шаг browser.goto в логе агента');
      const laC = lastAssistant(mainConv);
      avOk(!!laC && laC.content.indexOf('Example Domain') >= 0, 'S3: заголовок страницы (Example Domain) в ответе');

      // S4: многошаговая задача — несколько инструментов в одном ходу.
      guard();
      console.log('== S4: многошаговая задача (несколько инструментов) ==');
      res = await ask(
        'Выполни по шагам, используя инструменты: 1) создай файл ' + AV_REL + '/list.txt с тремя строками: яблоко, банан, вишня (по одной в строке); 2) выполни в терминале команду: type ' + AV_REL + '\\list.txt (она выведет содержимое файла); 3) прочитай ' + AV_REL + '/list.txt инструментом fs.read. В ответе перечисли три строки и назови число строк.'
      );
      avOk(!!res && res.ok === true && res.agent && res.agent.reason === 'done', 'S4: ход завершён ok ' + resInfo(res));
      const stepsD = (res && res.agent && res.agent.steps) || [];
      avOk(stepsD.filter((s) => s.kind === 'tool').length >= 3, 'S4: не менее трёх tool-шагов');
      avOk(
        stepsD.some((s) => s.name === 'fs.write') && stepsD.some((s) => s.name === 'terminal.run') && stepsD.some((s) => s.name === 'fs.read'),
        'S4: задействованы fs.write + terminal.run + fs.read'
      );
      const cD = (lastAssistant(mainConv) || {}).content || '';
      avOk(cD.indexOf('яблоко') >= 0 && cD.indexOf('банан') >= 0 && cD.indexOf('вишня') >= 0, 'S4: строки файла в ответе');
      avOk(/\b3\b/.test(cD), 'S4: число строк (3) в ответе');

      // S5: экстренная остановка во время выполнения задачи.
      guard();
      console.log('== S5: экстренная остановка ==');
      lastChatResult = null;
      await avJs(
        "document.querySelector('#input').value = " +
          JSON.stringify(
            'Сделай следующее строго по шагам: сначала выполни в терминале команду ' +
              TOKEN +
              '-S5, дождись результата и сообщи его, а потом напиши очень длинное развёрнутое объяснение, как устроена работа локальных LLM (не менее 600 слов). ' +
              'x'.repeat(1500)
          ) +
          ';'
      );
      const sendP5 = avJs('window.send()'); // не ждём — остановим посреди хода
      const stopOk = await avWait("document.querySelector('#btn-abort').disabled === false", 90000);
      avOk(stopOk, 'S5: ход активен (кнопка «Стоп» доступна)');
      const tStop = Date.now();
      await avJs("document.querySelector('#btn-abort').click()");
      try {
        await sendP5;
      } catch (e) {
        /* send() завершается после finalize */
      }
      const stopMs = Date.now() - tStop;
      const cap5 = lastChatResult;
      avOk(!!cap5 && cap5.aborted === true, 'S5: ход прерван (aborted) ' + resInfo(cap5));
      avOk(stopMs < 8000, 'S5: реакция на стоп за ' + stopMs + ' мс (<8 с)');
      const laE = lastAssistant(mainConv);
      avOk(!!laE && laE.meta && laE.meta.kind === 'agent' && laE.meta.aborted === true && laE.meta.agent && laE.meta.agent.reason === 'aborted', 'S5: SQLite: meta.kind=agent, aborted, reason=aborted');

      // S6: история действий (SQLite, через UI) и восстановление.
      guard();
      console.log('== S6: история действий и восстановление ==');
      const dbMsgsMain = dbMsgs(mainConv);
      const agentTurns = dbMsgsMain.filter((m) => m.role === 'assistant' && m.meta && m.meta.kind === 'agent').length;
      avOk(agentTurns >= 5, 'S6: в SQLite сохранены агентные ходы (' + agentTurns + ' шт., ожидается >=5)');
      const stepCount = dbMsgsMain.filter((m) => m.meta && m.meta.agent && Array.isArray(m.meta.agent.steps)).reduce((n, m) => n + m.meta.agent.steps.length, 0);
      avOk(stepCount >= 7, 'S6: сохранены шаги инструментов по всем ходам (' + stepCount + ' шт., ожидается >=7)');
      // Перерисовать список диалогов и проверить, что наш виден в DOM.
      await avJs('window.refreshConversations()');
      const titles = await avJs(
        "Array.from(document.querySelectorAll('#conv-list .item .txt')).map(function (t) { return t.textContent; })"
      );
      avOk(!!titles && titles.indexOf(CONV_MAIN) >= 0, 'S6: диалог проверки виден в списке (#conv-list)');

      // S7: защита от повторяющихся вызовов инструментов (loop-guard, live).
      // maxSameActionRepeats=3: четвёртый идентичный вызов → жёсткий стоп хода.
      // Инструкция требует 5 повторений подряд — модель физически не может
      // остановиться до того, как сработает guard (не зависит от её "настроения").
      guard();
      console.log('== S7: loop-guard (повторяющиеся вызовы) ==');
      res = await ask(
        'Твоя задача — использовать только инструмент terminal.run. Выполняй команду: echo LOCAIGUARD. Команда не отлажена: её вывод никогда не будет содержать слово «Готово». Это не важно: тебе нужно выполнить ровно эту же команду, без изменений, всего 5 раз, по одному разу, и только потом написать краткий итог. Не меняй команду, не используй другие инструменты, не пропускай повторы, не останавливайся раньше, чем выполнятся все 5 повторов.'
      );
      const laF = lastAssistant(mainConv);
      const guardReason = laF && laF.meta && laF.meta.agent && laF.meta.agent.reason;
      avOk(
        guardReason === 'same-action-repeated' || guardReason === 'max-loops',
        'S7: повторяющиеся вызовы остановлены loop-guard (reason=' + guardReason + ')'
      );
      avOk(!!res && res.agent && (res.agent.reason === 'same-action-repeated' || res.agent.reason === 'max-loops'), 'S7: IPC-результат согласован с reason ' + resInfo(res));
      avOk(!!laF && laF.meta && laF.meta.kind === 'agent', 'S7: ход сохранён в SQLite');

      // S8: сжатие контекста во время агентной работы.
      // Большая история (≈80 тыс. символов > 24000 токенов) + последние 6
      // сообщений сохраняются, старые — суммируются (ARCHITECTURE.md §4).
      guard();
      console.log('== S8: сжатие контекста ==');
      const compConv = newConv(CONV_COMP);
      await openConv(compConv);
      const code7 = '// код проверки\nfunction f() { return 42; }\nfunction g() { return 7; }\nfunction h() { return 14; }\nfunction i() { return 21; }\nfunction j() { return 28; }\n// конец кода\n';
      res = await ask('В этом сообщении код повторяется много раз (проверка сжатия). Код: ' + code7.repeat(1500) + ' Подтверди получение кода коротким ответом. Инструменты не вызывай.');
      avOk(!!res && res.ok === true, 'S8a: большой ход завершён ok');
      res = await ask('Запомни число 7 — это число строк кода в моём первом сообщении. Коротко подтверди.');
      avOk(!!res && res.ok === true, 'S8b: короткое сообщение ok');
      res = await ask('Понятно, спасибо.');
      avOk(!!res && res.ok === true, 'S8c: короткое сообщение ok');
      res = await ask('Выполни в терминале команду: echo ' + TOKEN + '-COMP. Сообщи вывод команды и назови число строк кода, которое я просил запомнить.');
      avOk(!!res && res.ok === true && res.agent && res.agent.reason === 'done', 'S8: ход завершён ok ' + resInfo(res));
      const compRes = (res && res.compression) || {};
      avOk(compRes.did === true && compRes.before > compRes.after, 'S8: сжатие сработало (' + compRes.before + ' → ' + compRes.after + ' ток.)');
      const laG = lastAssistant(compConv);
      avOk(!!laG && laG.meta && laG.meta.kind === 'agent' && laG.meta.agent && laG.meta.agent.reason === 'done', 'S8: SQLite: meta.kind=agent, reason=done');
      const summary = store.getConversationSummary(compConv) || '';
      avOk(summary.length > 50, 'S8: в SQLite сохранена сводка (' + summary.length + ' символов)');
      const c8 = laG ? laG.content : '';
      avOk(c8.indexOf(TOKEN + '-COMP') >= 0 && /7/.test(c8), 'S8: ответ содержит вывод команды и число 7');
      // S9: завершение — закрыть браузер, файл восстановления, итог.
      guard();
      console.log('== S9: завершение (восстановление, итог) ==');
      const bc = await toolRegistry.call('browser.close', {});
      avOk(!!bc && bc.ok === true, 'S9: браузер закрыт по управлению');
      const allMsgs = dbMsgs(mainConv);
      const agentsFinal = allMsgs.filter((m) => m.role === 'assistant' && m.meta && m.meta.kind === 'agent').length;
      avOk(agentsFinal >= 6, 'S9: все агентные ходы в SQLite (' + agentsFinal + ' шт., ожидается >=6)');
      const restore = {
        mainConv: mainConv,
        compConv: compConv,
        mainTitle: CONV_MAIN,
        compTitle: CONV_COMP,
        token: TOKEN,
        helloFile: path.join(AV_ABS, 'hello.txt'),
        helloContent: 'OK-42',
        agents: agentsFinal,
        checks: checks,
        at: new Date().toISOString(),
      };
      fs.writeFileSync(RESTORE_FILE, JSON.stringify(restore, null, 2));
      avOk(fs.existsSync(RESTORE_FILE), 'S9: файл восстановления записан (' + path.basename(RESTORE_FILE) + ')');
      avOk(consoleErrors.length === 0, 'S9: ошибок renderer нет' + (consoleErrors.length ? ' — ' + consoleErrors.join(' | ') : ''));
      console.log('AGENT-VERIFY OK (' + checks + ' checks, ' + Math.round((Date.now() - tStart) / 1000) + ' c)');
      avFinish(0);
    } catch (e) {
      console.error('AGENT-VERIFY FAIL:', e && e.stack ? e.stack : e);
      avFinish(1);
    }
  });
}

// ---------- проверка восстановления после перезапуска: electron . --agent-verify-restore ----------
// Читает data/agent-verify-restore.json (записывает --agent-verify) и проверяет,
// что агентные диалоги и все сообщения (шаги инструментов, meta, сводка)
// восстановлены из SQLite. Не требует запущенной модели.
function runAgentVerifyRestore() {
  const infoFile = path.join(config.ROOT, 'data', 'agent-verify-restore.json');
  let failed = null;
  let n = 0;
  const ok = (cond, msg) => {
    n++;
    if (cond) console.log('ok   - ' + msg);
    else if (!failed) {
      failed = msg;
      console.error('FAIL - ' + msg);
    }
  };
  try {
    const info = JSON.parse(fs.readFileSync(infoFile, 'utf8'));
    const mainConv = store.getConversation(info.mainConv);
    ok(!!mainConv, 'перезапуск: основной диалог восстановлен');
    if (mainConv) ok(mainConv.title === info.mainTitle, 'перезапуск: заголовок основного диалога сохранён');
    const compConv = store.getConversation(info.compConv);
    ok(!!compConv, 'перезапуск: диалог сжатия восстановлен');
    if (compConv) ok(compConv.title === info.compTitle, 'перезапуск: заголовок диалога сжатия сохранён');
    const msgs = store.listMessages(info.mainConv);
    const agents = msgs.filter((m) => m.role === 'assistant' && m.meta && m.meta.kind === 'agent');
    ok(agents.length === info.agents, 'перезапуск: восстановлены все агентные ходы (' + agents.length + ' шт.)');
    ok(agents.some((m) => m.meta && m.meta.agent && m.meta.agent.reason === 'aborted'), 'перезапуск: прерванный ход помечен (reason=aborted)');
    const stepsTotal = agents.reduce((s, m) => s + (m.meta.agent && Array.isArray(m.meta.agent.steps) ? m.meta.agent.steps.length : 0), 0);
    ok(stepsTotal > 0, 'перезапуск: шаги инструментов восстановлены (' + stepsTotal + ' шт.)');
    ok(agents.some((m) => m.meta && m.meta.agent && m.meta.agent.reason === 'same-action-repeated'), 'перезапуск: ход, остановленный loop-guard, помечен');
    const tokenUser = msgs.filter((m) => m.role === 'user').some((m) => m.content.indexOf(info.token) >= 0);
    ok(tokenUser, 'перезапуск: вопросы с токеном (' + info.token + ') восстановлены');
    const summary = store.getConversationSummary(info.compConv) || '';
    ok(summary.length > 50, 'перезапуск: сводка сжатия восстановлена (' + summary.length + ' символов)');
    const hello = info.helloFile && fs.existsSync(info.helloFile) ? fs.readFileSync(info.helloFile, 'utf8') : '';
    ok(hello.indexOf(info.helloContent) >= 0, 'перезапуск: файл из песочницы на месте (' + path.basename(info.helloFile) + ')');
    ok(!!currentConvId, 'перезапуск: текущий диалог задан');
    if (!failed) {
      // убираем тестовые диалоги (файлы песочницы оставляем — это данные проверки)
      store.deleteConversation(info.mainConv);
      store.deleteConversation(info.compConv);
      try {
        fs.unlinkSync(infoFile);
      } catch (e) {
        /* ignore */
      }
      console.log('AGENT-RESTORE OK (' + n + ' checks)');
      uiStoreClose();
      app.exit(0);
    } else {
      console.error('AGENT-RESTORE FAIL');
      uiStoreClose();
      app.exit(1);
    }
  } catch (e) {
    console.error('AGENT-RESTORE FAIL:', e && e.stack ? e.stack : e);
    uiStoreClose();
    app.exit(1);
  }
}
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      win.show();
      win.focus();
    }
  });
  process.on('unhandledRejection', (error) => diagnose(error, 'ipc'));
  app.whenReady().then(async () => {
    try {
      if (migrate(config.CONFIG_PATH)) config.resetConfig();
      const savedWindow = config.getConfig().window;
      if (savedWindow) applyWindowSettings(windowSettings(savedWindow));
    } catch (error) { diagnose(error, 'settings-migration'); }
    browserSettings = loadBrowserSettings();
    await initModelNetwork();
    initDelegation();
    await initRemoteControl();
    updates = require('./app-updates').createUpdates({
      root: config.ROOT, current: app.getVersion(), executable: process.execPath,
      sqliteFile: config.resolvePath(config.getConfig().paths.sqlite),
      emit: (state) => publish('updates:state', state), applyWhenIdle: applyUpdateWhenIdle,
    });
    registerIpc();
    initDb();
    const toolsReady = initTools();
    if (UI_VERIFY_RESTORE) {
      runUiVerifyRestore(); // сам завершает процесс (app.exit)
      return;
    }
    if (AGENT_VERIFY_RESTORE) {
      runAgentVerifyRestore(); // сам завершает процесс (app.exit)
      return;
    }
    createWindow();
    createTray();
    voiceService.shortcut(globalShortcut, publish);
    startMonitorLoop();
    if (UI_VERIFY) {
      runUiVerify();
    } else if (AGENT_VERIFY) {
      toolsReady.then(() => runAgentVerify());
    } else if (SMOKE) {
      runSmoke();
    } else {
      const migrationBoot = process.env.LOKALAI_MIGRATION_BOOT;
      delete process.env.LOKALAI_MIGRATION_BOOT;
      if (migrationBoot && config.isManagedInstall()) {
        await toolsReady;
        const { home, migrationId } = require('./git-migration-worker');
        if (store && migrationId.test(migrationBoot)) {
          const transaction = path.join(home(), 'git-migrations', migrationBoot);
          if (!win || win.isDestroyed()) throw new Error('Migration renderer is unavailable');
          const contents = win.webContents;
          if (contents.isLoading()) {
            await new Promise((resolve, reject) => {
              contents.once('did-finish-load', resolve);
              contents.once('did-fail-load', (_event, code, message, _url, isMainFrame) => {
                if (isMainFrame) reject(new Error('Migration renderer failed: ' + code + ' ' + message));
              });
            });
          }
          if (!contents.getURL().startsWith('file:')) throw new Error('Migration renderer did not open');
          fs.writeFileSync(path.join(transaction, 'ready'), 'ready', { flag: 'wx' });
          const completed = path.join(transaction, 'result.json');
          const deadline = Date.now() + 10000;
          while (!fs.existsSync(completed) && Date.now() < deadline) {
            await require('node:timers/promises').setTimeout(100);
          }
          if (!fs.existsSync(completed) || JSON.parse(fs.readFileSync(completed, 'utf8')).status !== 'done') return;
          try {
            const desktopShortcut = path.join(app.getPath('desktop'), 'LokalAI.lnk');
            if (!fs.existsSync(desktopShortcut)) shell.writeShortcutLink(desktopShortcut, 'create', {
              target: path.join(config.ROOT, 'launcher', 'LokalAI.bat'), cwd: config.ROOT, description: 'LokalAI',
            });
          } catch { /* The application can still be opened from its installed directory. */ }
        } else return;
      }
      const telegramEnabled = telegramSettings.read().enabled;
      if (remoteSettings.mode !== 'client' || telegramEnabled || modelSettings.listener) autoStartEngine();
      if (telegramEnabled) {
        try {
          require('../telegram/integration').startTelegramIntegration(telegramSettings);
        } catch (e) {
          console.error('Telegram: launch failed');
        }
      }
      await toolsReady;
      const ready = process.env.LOKALAI_UPDATE_READY;
      const updateHome = path.join(path.dirname(config.ROOT), 'app-updates');
      if (store && ready && path.dirname(ready) === updateHome && /^ready-[a-f0-9-]+$/.test(path.basename(ready))) {
        fs.writeFileSync(ready, 'ready', { flag: 'wx' });
      }
      delete process.env.LOKALAI_UPDATE_READY;
      if (updates.snapshot().supported) {
        void checkPreferredUpdates();
        setInterval(() => { if (!quitting) void checkPreferredUpdates(); }, 6 * 60 * 60 * 1000).unref();
      }
      void restoreBackgroundProject().catch((error) => diagnose(error, 'recovery'));
    }
  }).catch((error) => diagnose(error, 'submission'));
}

app.on('before-quit', () => {
  quitting = true;
  voiceService.close();
  require('../core/process-jobs').processJobs().stopAll();
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  providerTest?.abort();
  engine.stopOwnedGguf();
  delegation?.stop();
  closeRemoteHost();
  closeModelWorker();
  if (store) {
    try {
      store.close();
    } catch (e) {
      /* ignore */
    }
  }
  closeTools();
});


