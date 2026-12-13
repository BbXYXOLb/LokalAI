'use strict';
// Реестр инструментов агента (ARCHITECTURE.md §8).
//
// Формат инструмента: { name, description, inputSchema, run(args, ctx) }.
//   inputSchema — JSON Schema (поддерживаются: properties.type, required);
//   run(args, ctx) — асинхронная функция, возвращает результат (любой JSON).
//
// call() никогда не бросает: возвращает { ok, result } или { ok: false, error }.
// openai() — формат для /v1/chat/completions (function calling).
function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

// Лёгкая валидация аргументов по inputSchema (без глубокого JSON Schema).
// Возвращает строку-ошибку или null.
function validateArgs(schema, args) {
  if (!schema || typeof schema !== 'object') return null;
  const props = schema.properties || {};
  const required = schema.required || [];
  for (const r of required) {
    if (args == null || args[r] === undefined || args[r] === null) {
      return 'нет обязательного аргумента: ' + r;
    }
  }
  if (args == null || typeof args !== 'object' || Array.isArray(args)) return 'аргументы должны быть объектом';
  for (const k of Object.keys(args)) {
    const spec = props[k];
    if (!spec || !spec.type) continue; // лишние аргументы разрешены
    const v = args[k];
    const t = spec.type;
    if (t === 'string' && typeof v !== 'string') return 'аргумент «' + k + '»: ожидается string';
    if (t === 'integer' && !Number.isSafeInteger(v)) return 'аргумент «' + k + '»: ожидается integer';
    if (t === 'number' && (typeof v !== 'number' || !isFinite(v))) return 'аргумент «' + k + '»: ожидается number';
    if (t === 'boolean' && typeof v !== 'boolean') return 'аргумент «' + k + '»: ожидается boolean';
    if (t === 'array' && !Array.isArray(v)) return 'аргумент «' + k + '»: ожидается array';
    if (t === 'object' && (typeof v !== 'object' || v === null || Array.isArray(v))) return 'аргумент «' + k + '»: ожидается object';
  }
  return null;
}

function isTool(t) {
  return (
    t &&
    typeof t === 'object' &&
    typeof t.name === 'string' &&
    typeof t.run === 'function'
  );
}

function createRegistry() {
  const map = Object.create(null);

  function register(tool) {
    if (!isTool(tool)) throw new Error('некорректный инструмент (нужно name+run)');
    if (map[tool.name]) throw new Error('инструмент уже зарегистрирован: ' + tool.name);
    map[tool.name] = tool;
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
      if (!t) return { ok: false, error: 'неизвестный инструмент: ' + name };
      const verr = validateArgs(t.inputSchema, args);
      if (verr) return { ok: false, code: 'INVALID_TOOL_ARGUMENTS', error: verr, recoverable: true,
        example: t.example || Object.fromEntries((t.inputSchema.required || []).map(field => {
          const spec = t.inputSchema.properties?.[field] || {};
          return [field, spec.enum?.[0] ?? ({ array: [], integer: spec.minimum ?? 1, number: 1, boolean: false, object: {} }[spec.type] ?? '<' + field + '>')];
        })) };
      try {
        const result = await t.run(args || {}, context);
        return { ok: true, result };
      } catch (e) {
        const result = { ok: false, error: String((e && e.message) || e) };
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