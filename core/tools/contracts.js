'use strict';

const { createHash } = require('node:crypto');

// No coercion, mutation, network references or shared schema IDs between MCP servers.
let ajv;
const validators = new WeakMap();

const schemaError = 'Недопустимая схема инструмента';
function validateArgs(schema, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'аргументы должны быть объектом';
  if (schema == null || schema === true) return null;
  try {
    let check = validators.get(schema);
    if (!check) {
      ajv ??= new (require('ajv'))({ allErrors:true, ownProperties: true, strict: false, addUsedSchema: false });
      check = ajv.compile(schema);
      if (check.$async) return schemaError;
      validators.set(schema, check);
    }
    if (check(args)) return null;
    const reasons = [];
    let choice = false;
    if (check.errors.some(e => e.keyword === 'oneOf' && !e.instancePath)) {
      const alternatives = schema.oneOf?.map(branch => branch.required?.length === 1 && branch.required[0]);
      if (alternatives?.every(Boolean)) {
        choice = true;
        reasons.push('/ — укажи ровно одно поле из вариантов ' + alternatives.join(', '));
      }
    }
    for (const {keyword,instancePath,params,message,schemaPath} of check.errors) {
      if (choice && schemaPath.startsWith('#/oneOf')) continue;
      const reason = {
        required: 'нет обязательного аргумента ' + params.missingProperty,
        additionalProperties: 'неизвестное поле ' + params.additionalProperty,
        type: 'ожидается ' + params.type,
        enum: 'допустимые значения ' + JSON.stringify(params.allowedValues),
        oneOf: 'нужен ровно один из вариантов схемы',
        not: 'запрещённое сочетание полей',
        minimum: 'минимум ' + params.limit,
        maximum: 'максимум ' + params.limit,
      }[keyword] || message;
      reasons.push((instancePath || '/') + ' — ' + reason);
    }
    return [...new Set(reasons)].join(' · ');
  } catch {
    return schemaError;
  }
}

// Keep transport provenance off the wire and out of checkpoints. Never log argument values.
const wireArgs = new WeakMap();
function traceArguments(name, args, fragments) {

  const fields = ['cmd','command','executable','args','cwd','timeout'].filter(k=>Object.hasOwn(args,k));
  const other = Object.keys(args).length - fields.length;
  const origin = fragments == null ? 'HTTP' : 'SSE, фрагментов ' + fragments;
  wireArgs.set(args, {hash:digest(args), origin, summary:origin + ', поля ' + (fields.join(', ') || '—') + (other ? ', прочих ' + other : '')});
}

// Report observed fields only. Do not copy unknown model keys or argument values.
function argumentShape(schema, args) {
  const wire = wireArgs.get(args);
  const fields = schema.properties || {};
  const keys = Object.keys(args);
  const known = keys.filter(k => Object.hasOwn(fields,k));
  return {
    count:keys.length, unknown:keys.length-known.length,
    present:Object.fromEntries(known.slice(0,20).map(k => [k,
      Array.isArray(args[k]) ? 'array' : args[k] === null ? 'null' : typeof args[k]])),
    ...(wire && {origin:wire.origin, unchanged:wire.hash === digest(args)}),
  };
}

function argumentIssue(tool, args) {
  const schema = tool.inputSchema;
  const error = validateArgs(schema, args);
  if (!error) return null;
  const invalid = error === schemaError;
  if (invalid) return { ok: false, code: 'INVALID_TOOL_SCHEMA', error, recoverable: false };
  const wire = wireArgs.get(args);
  const trace = wire ? ' · ' + wire.summary + (wire.hash === digest(args) ? ' · без изменений' : ' · изменены до проверки') : '';
  return { ok: false, error:error + trace, code: 'INVALID_TOOL_ARGUMENTS',
    recoverable: true, example: tool.example || Object.fromEntries((schema?.required || []).map(field => {
      const spec = schema.properties?.[field] || {};
      return [field, spec.enum?.[0] ?? ({ array: [], integer: spec.minimum ?? 1, number: 1, boolean: false, object: {} }[spec.type] ?? '<' + field + '>')];
    })) };
}

// The wire contract is additive. Legacy registry callers keep the original receipt.
function toolFailure(error) {
  if (error instanceof TypeError || error instanceof ReferenceError || error?.code === 'TOOL_RUNTIME_ERROR') {
    return { ok: false, code: 'TOOL_RUNTIME_ERROR', error: 'Внутренний сбой инструмента (' + error.name +
      '). Результат неизвестен. Проверь состояние другим инструментом, не повторяй действие.' };
  }
  return { ok: false, error: String(error?.message || error),
    ...(['ENOENT','EACCES','ENOSPC','ECONNREFUSED','ECONNRESET','ETIMEDOUT'].includes(error?.code) ? {code:error.code} : {}) };
}

function outcome(receipt) {
  const result = receipt.result;
  if (result?.uncertain === true || result?.status === 'uncertain') {
    receipt = { ...receipt, ok:false, code:'EFFECT_UNKNOWN', error:'Исход операции неизвестен. Сверьте результат перед продолжением.' };
  }
  const failed = receipt.ok && (result?.timeout === true || typeof result?.exit === 'number' && result.exit !== 0 || result?.exit === null && !!result.reason);
  const ok = receipt.ok && !failed;
  const code = receipt.code || (ok ? 'OK' : failed ? result.timeout ? 'COMMAND_TIMEOUT' : 'COMMAND_FAILED' : 'TOOL_ERROR');
  const phase = ok ? 'completed' :
    code === 'TOOL_RUNTIME_ERROR' ? 'runtime' : code === 'INVALID_TOOL_ARGUMENTS' ? 'validation' : code === 'COMMAND_SYNTAX' ? 'syntax' :
    /^(TOOL_UNAVAILABLE|INVALID_TOOL_SCHEMA|DOCKER_UNAVAILABLE)$/.test(code) ? 'availability' :
    /^(ACCESS_|APPROVAL_|COMMAND_POLICY|PROJECT_SCOPE|TERMINAL_SCOPE|TOOL_DENIED)/.test(code) ? 'policy' :
    /^(ABORTED|PROCESS_CANCELLED)$/.test(code) ? 'cancelled' : 'execution';
  const source = ok ? 'tool' : phase === 'policy' ? 'permission' :
    ['syntax','validation'].includes(phase) ? 'model' :
    /^(DOCKER_|ENOENT|ENOSPC|ECONN|ETIMEDOUT|EACCES)/.test(code) ? 'environment' :
    ['runtime','availability'].includes(phase) || code === 'EFFECT_UNKNOWN' ? 'runtime' : 'tool';
  return { ...receipt, ok, code, phase, source, recoverable: !!receipt.recoverable,
    ...(!ok && !receipt.error ? { error: result?.timeout ? 'Истекло время операции' : 'Код выхода ' + result?.exit } : {}) };
}

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function manifest(schemas) {
  return { version: 1, appVersion: require('../../package.json').version, names: schemas.map(s => s.function.name), hash: digest(schemas) };
}

// Schema visibility is a ceiling. Paths, arguments and consent are checked again at dispatch.
async function catalog(registry, mode, scope, unattended = false) {
  const decisions = Object.create(null);
  const schemas = [];
  for (const schema of registry.openai()) {
    const name = schema.function.name;
    const tool = registry.get(name);
    const policy = await mode(name, { tool, scope, unattended, autonomousProject: unattended, scopedSandbox: scope?.sandbox });
    let reason = policy === 'deny' ? 'policy' : tool.availability?.();
    if (name.startsWith('system.') && scope?.diagnosticsAllowed?.() === false) reason = 'diagnostics';
    if (tool.parent && await mode(tool.parent) === 'deny') reason = 'parent-policy';
    decisions[name] = reason || (policy === 'confirm' ? 'confirm' : 'conditional');
    if (!reason) schemas.push(schema);
  }
  return { schemas, decisions, ...manifest(schemas) };
}

module.exports = { traceArguments, argumentShape, toolFailure, validateArgs, argumentIssue, outcome, catalog, manifest, digest };
