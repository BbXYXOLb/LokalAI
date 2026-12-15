'use strict';
// Реестр инструментов агента (ARCHITECTURE.md §8).
//
// Формат инструмента: { name, description, inputSchema, run(args, ctx) }.
//   inputSchema — JSON Schema Draft 7;
//   run(args, ctx) — асинхронная функция, возвращает результат (любой JSON).
//
// call() никогда не бросает: возвращает { ok, result } или { ok: false, error }.
// openai() — формат для /v1/chat/completions (function calling).
const { validateArgs, argumentIssue, toolFailure } = require('./contracts');

function isTool(t) {
  return (
    t &&
    typeof t === 'object' &&
    typeof t.name === 'string' &&
    typeof t.run === 'function'
  );
}

function createRegistry({ closed = false } = {}) {
  const map = Object.create(null);

  function register(tool) {
    if (!isTool(tool)) throw new Error('некорректный инструмент (нужно name+run)');
    if (map[tool.name]) throw new Error('инструмент уже зарегистрирован: ' + tool.name);
    const schema = tool.inputSchema;
    // Built-in tools declare their complete top-level argument list.
    // Respect open-world schemas supplied by external MCP servers.
    map[tool.name] = closed && schema?.properties && schema.additionalProperties == null && !tool.name.startsWith('mcp__')
      ? { ...tool, inputSchema: { ...schema, additionalProperties: false } } : tool;
    return registry;
  }

  const registry = {
    register,
    addMany(list) {
      for (const t of list || []) register(t);
      return registry;
    },
    get(name) {
      return map[name] || null;
    },
    names() {
      return Object.keys(map).sort();
    },
    list() {
      return registry.names().map((n) => map[n]);
    },
    // Метаданные инструмента для агента (ARCHITECTURE.md §8): parallel: true
    // — инструмент можно выполнять параллельно в партии read-only вызовов.
    meta(name) {
      const t = map[name];
      if (!t) return null;
      return {
        name: t.name,
        description: t.description || '',
        parallel: t.parallel === true,
      };
    },
    // Формат OpenAI /v1 (function calling).
    openai() {
      return registry
        .names()
        .map((n) => {
          const t = map[n];
          return {
            type: 'function',
            function: {
              name: t.name,
              description: t.description || '',
              parameters: t.inputSchema || { type: 'object', properties: {} },
            },
          };
        });
    },
    // Выполнение инструмента. Никогда не бросает:
    //   { ok: true, result } | { ok: false, error }
    async call(name, args, context = {}) {
      const t = map[name];
      if (!t) return { ok: false, code: 'TOOL_UNAVAILABLE', error: 'неизвестный инструмент: ' + name };
      const issue = argumentIssue(t, args);
      if (issue) return issue;
      try {
        const result = await t.run(args || {}, context);
        return { ok: true, result };
      } catch (e) {
        const result = toolFailure(e);
        if (e?.code === 'PROJECT_SCOPE') Object.assign(result, { code: e.code, alternatives: e.alternatives, recoverable: !!e.alternatives?.length });
        if (e?.code === 'INPUT_BUDGET' || e?.code === 'INVALID_TOOL_ARGUMENTS') result.code = e.code;
        if (e?.blocker) Object.assign(result, { code: e.blocker.code, blocker: e.blocker });
        if (e?.code === 'ACCESS_DENIED') Object.assign(result, { code: e.code, path: e.path, operation: e.operation, grantable: e.grantable, workspaceCode: e.workspaceCode });
        return result;
      }
    },
    close() {
      const closers = [];
      for (const n of registry.names()) {
        if (typeof map[n].close === 'function') closers.push(map[n].close());
      }
      return Promise.all(closers).then(() => true);
    },
  };

  return registry;
}

module.exports = { createRegistry, validateArgs, isTool };

if (typeof window !== 'undefined') {
  window.ToolsRegistry = module.exports;
}