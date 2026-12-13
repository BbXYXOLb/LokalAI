'use strict';
// Сборка реестра инструментов из config (ARCHITECTURE.md §8, §10).
// buildTools(cfg) — синхронно: fs, terminal, browser, project, web.
// addMcpTools(registry, cfg.mcp.servers) — асинхронно (подключение серверов).
const config = require('../config');
const registryMod = require('./registry');
const fsTools = require('./fs');
const { createAndroidTools } = require('./android');
const { createSystemTools } = require('./system');
const terminalTools = require('./terminal');
const browserTools = require('./browser');
const mcp = require('./mcp');
const projectTools = require('./project');
const webTools = require('./web');
const { createDocumentTools } = require('./documents');

function buildTools(cfg, opts = {}) {
  const cfg2 = cfg || config.getConfig();
  const safety = cfg2.safety || {};
  const limits = cfg2.limits || {};
  const paths = cfg2.paths || {};
  const webCfg = cfg2.web || {};
  const check = opts.scope?.check;
  const protect = opts.scope ? undefined : opts.protect;
  const sandboxRoot = opts.scope?.root || config.sandboxPath(cfg2);
  const projectsDir = opts.scope?.root || config.resolvePath(paths.projectsDir || 'data/projects');
  const profileDir = config.resolvePath(paths.browserProfile || 'data/browser');

  const registry = registryMod.createRegistry();

  const browser = opts.scope ? { tools: [] } : browserTools.createBrowserTools({
    profileDir, protect, sandboxRoot, allowedReadPaths: (safety.allowedReadPaths || []).map(config.resolvePath),
    taskData: opts.taskData, approveUpload: opts.approveUpload, hasProjects: opts.hasProjects, createAdapter: opts.createBrowserAdapter, getSession: opts.getBrowserSession,
  });

  const fsList = fsTools.createFsTools({
    check, protect, sandboxRoot,
    allowedReadPaths: safety.allowedReadPaths || [],
    allowedWritePaths: safety.allowedWritePaths || [],
    maxReadChars: limits.maxToolResultChars || 20000,
  });

  const documents = createDocumentTools({
    check, protect, sandboxRoot, allowedReadPaths: safety.allowedReadPaths, allowedWritePaths: safety.allowedWritePaths,
  });
  const termList = terminalTools.createTerminalTools({
    check, protect, sandboxRoot, scope: opts.scope,
    maxOutputChars: limits.maxToolResultChars || 20000,
    blockedPatterns: safety.blockedCommandPatterns || [],
  });

  if (!opts.scope?.id) termList.pop(); // Log reads require a registered workspace.

  const projList = projectTools.createProjectTools({
    check, protect, projectsDir,
    runTerminal: (cmd, cwd, context) => registry.get('terminal.run').run({ cmd, cwd }, context),
    safeTerminal: (cmd, cwd) => registry.get('terminal.run').safeCommand({ cmd, cwd }),
  });

  const browserList = browser.tools.map((t) => Object.assign({}, t));

  // Web (web.search / web.read) — выключается настройкой web.enabled=false.
  let webList = [];
  if ((!opts.scope || opts.canShare?.()) && webCfg.enabled !== false) {
    webList = webTools.createWebTools({
      maxResults: webCfg.maxResults || 8,
      maxChars: limits.maxToolResultChars || 20000,
      timeoutMs: webCfg.timeoutMs || 20000,
    });
  }

  if (opts.scope) webList = webList.filter(t => t.name !== 'weather').map(t => ({ ...t, run(args, ctx) {
    if (!opts.canShare?.()) throw new Error('Передача данных проекта запрещена');
    return t.run(args, ctx);
  } }));
  for (const t of fsList.concat(createSystemTools(), createAndroidTools({ scope: opts.scope, root: config.resolvePath('data/android') }), termList, projList, browserList, webList, documents)) registry.register(opts.scope ? { ...t, parallel: false } : t);
  if (browser.close) {
    // Браузер (playwright) закрывается вместе с реестром инструментов.
    const origClose = registry.close.bind(registry);
    const bc = browser.close;
    registry.close = () => origClose().then(() => bc().catch(() => {}));
  }
  return registry;
}

module.exports = { buildTools, addMcpTools: mcp.addMcpTools };