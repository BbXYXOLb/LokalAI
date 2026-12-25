'use strict';

const awaitingApproval = (code) => code?.startsWith('APPROVAL_') || code === 'TERMINAL_SCOPE';

const path = require('node:path');
const { randomUUID } = require('node:crypto');

const { textError } = require('./input-budget');

const defaults = Object.freeze({
  mode: 'auto', project: '', planner: 'local', maxTasks: 12, context: 12000,
  tokenBudget: 1000000, output: 8192, steps: 12, noProgress: 3, progressRetries: 1, attempts: 2, parallel: 2, wallMinutes: 480, autoContinue: true, constraints: '', testCommand: '',
});
const settingsRanges = {
  tokenBudget: [30000, 10000000], maxTasks: [1, 24], context: [2048, 1048576], output: [256, 65536], steps: [1, 500],
  noProgress: [1, 30], progressRetries: [0, 4], attempts: [1, 4], parallel: [1, 4], wallMinutes: [1, 1440],
};

function settings(input = {}) {
  const clean = { ...defaults, ...input };
  if (!['agent', 'auto', 'project', 'autonomous'].includes(clean.mode) || typeof clean.autoContinue !== 'boolean' || typeof clean.constraints !== 'string' || clean.constraints.length > 4000 ||
      typeof clean.testCommand !== 'string' || clean.testCommand.length > (/^lokalai-project sha256:[a-f0-9]{64} android-/.test(clean.testCommand) ? 96 * 1024 : 300) || /[\r\n\0]/.test(clean.testCommand) ||
      (clean.project !== '' && !validId(clean.project)) || !validId(clean.planner)) throw new Error('Проверьте режим, проект и планировщик');
  for (const [key, [min, max]] of Object.entries(settingsRanges)) {
    if (!Number.isInteger(clean[key]) || clean[key] < min || clean[key] > max) throw new Error('Недопустимый параметр ' + key);
  }
  return Object.fromEntries(Object.keys(defaults).map((key) => [key, clean[key]]));
}

function projectBudget(run) {
  // Existing plans keep their saved ceiling until the user increases it.
  const limit = run.config.tokenBudget ?? Math.min(250000, Math.max(30000, run.config.context * run.config.maxTasks));
  const used = run.localTokens || 0;
  return { limit, used, remaining: Math.max(0, limit - used), percent: used / limit * 100 };
}

function validId(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value);
}

function relative(value) {
  return typeof value === 'string' && value.length <= 240 &&
    value.split('/').every((part) => /^[\p{L}\p{N}_. -]+$/u.test(part) &&
      part === part.trim() && !part.startsWith('.') && !/[. ]$/.test(part) &&
      !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part));
}

// Validate spelling before resolving, so normalization cannot erase traversal or aliases.
function planPath(value, root) {
  if (typeof value !== 'string' || value.length > 32767 || /[\x00-\x1f]/.test(value)) throw new Error('недопустимый путь');
  const windows = !!root && (process.platform === 'win32' || /^[a-z]:[\\/]|^\\\\/i.test(root));
  const flavor = windows ? path.win32 : path.posix;
  const source = value.replace(/\\/g, '/').replace(/^\.\//, '');
  if (source.split('/').includes('..') || /^\/\/[?.]\//.test(source) || /^[a-z]:(?!\/)/i.test(source)) throw new Error('обход пути запрещён');
  const absolute = flavor.isAbsolute(source);
  if (absolute && (!root || flavor.parse(source).root === flavor.parse('/').root && windows)) throw new Error('нужен путь относительно корня проекта');
  const candidate = absolute ? flavor.relative(root, source).replace(/\\/g, '/') : source;
  if (!relative(candidate) || source.split('/').some((part) => /[ .]$/.test(part))) throw new Error('путь вне проекта или недопустимое имя файла');
  return candidate;
}

class PlanValidationError extends Error {
  constructor(field, message, value, kind = 'semantic') {
    super(field + ': ' + message);
    this.field = field;
    this.kind = kind;
    this.expected = message;
    this.value = value;
  }
}

function normalizeField(value, root, field) {
  try { return planPath(value, root); }
  catch (error) { throw new PlanValidationError(field, error.message, value); }
}

function requiredText(value, length, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > length) throw new PlanValidationError(label, 'Ожидается непустая строка до ' + length + ' символов' + (typeof value === 'string' ? ', получено ' + value.length : ''), value, 'schema');
  return value.trim();
}

function list(value, limit, check, label) {
  if (!Array.isArray(value) || value.length > limit || value.some((entry) => !check(entry))) throw new PlanValidationError(label, 'Ожидается массив до ' + limit + ' допустимых элементов', value, 'schema');
  return [...new Set(value)];
}

const { settle } = require('./escalation');
const { parseModelJson, planObject } = require('./plan-response');
const maxCriteria = 12;
const limits = {files:12,artifacts:8,contracts:12,title:120,fragment:500,inputs:8,input:300,decisions:10,decision:500,weight:100,priority:5};
const artifactChecks = ['changed', 'contains', 'json', 'javascript', 'records', 'workbook'];
const criteriaRule = 'criteria — обязательный массив от 1 до ' + maxCriteria + ' объектов. Пустой массив запрещён. ' +
  'Для каждого пути artifacts нужна проверка с тем же path и type из ' + artifactChecks.join(', ') + '. ' +
  'Для contains обязателен text. exists проверяет только входы. Для discovery:true единственный критерий {"type":"discovery"}, для внешней консультации — {"type":"advice"}.';

function validatePlan(input, config, providers = [], root) {
  const raw = planObject(input);
  const key = (file) => root && (process.platform === 'win32' || path.win32.isAbsolute(root) && !root.startsWith('/')) ? file.toLowerCase() : file;
  if (!raw || !Array.isArray(raw.tasks) || !raw.tasks.length || raw.tasks.length > config.maxTasks) {
    throw new PlanValidationError('tasks', 'План должен содержать от 1 до ' + config.maxTasks + ' подзадач', raw?.tasks?.length, 'schema');
  }
  const {add,check: inspect,finish} = require('./structured-response').validation();
  const tasks = raw.tasks.map((entry, index) => {
    const field = "tasks[" + index + "]";
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      add(new PlanValidationError(field, 'Нужен объект этапа', entry, 'schema'));
      return {id:null, dependencies:[]};
    }
    if (!validId(entry?.id)) add(new PlanValidationError(field + '.id', 'ID до 64 латинских букв, цифр, _ и -, начинается с буквы или цифры', entry?.id, 'schema'));
    if (!['local', ...providers].includes(entry.model)) add(new PlanValidationError(field + '.model', 'Доступные модели: ' + ['local', ...providers].join(', '), entry.model));
    if (!Number.isInteger(entry.priority) || entry.priority < 1 || entry.priority > limits.priority) add(new PlanValidationError(field + '.priority', 'Ожидается целое число 1–5', entry.priority, 'schema'));
    const local = entry.model === 'local';
    const discovery = entry.discovery === true;
    if (entry.discovery != null && typeof entry.discovery !== 'boolean') {
      add(new PlanValidationError(field + '.discovery', 'Ожидается логическое значение', entry.discovery, 'schema'));
    }
    const weight = entry.weight ?? 1;
    if (!Number.isInteger(weight) || weight < 1 || weight > limits.weight) {
      add(new PlanValidationError(field + '.weight', 'Вес этапа должен быть целым числом от 1 до 100', weight, 'schema'));
    }
    function paths(name, max) {
      const values = entry[name];
      if (!Array.isArray(values) || values.length > max) {
        add(new PlanValidationError(field + '.' + name, 'Ожидается массив до ' + max + ' путей', values, 'schema'));
      }
      return Array.isArray(values) && values.length <= max ? values : [];
    }
    const files = [...new Map(paths('files', limits.files)
      .map((value, i) => inspect(()=>normalizeField(value, root, field + '.files[' + i + ']'))).filter(Boolean).map((file) => [key(file), file])).values()];
    const byPath = new Map(files.map((file) => [key(file), file]));
    const artifacts = [...new Set(paths('artifacts', limits.artifacts).map((value, i) => inspect(()=>{
      const label = field + '.artifacts[' + i + ']';
      const file = byPath.get(key(normalizeField(value, root, label)));
      if (!file) throw new PlanValidationError(label, 'путь артефакта отсутствует в files этапа ' + entry.id, value);
      return file;
    })).filter(Boolean))];
    const criteria = Array.isArray(entry.criteria) && entry.criteria.length <= maxCriteria ? entry.criteria : [];
    if (!criteria.length) add(new PlanValidationError(field + '.criteria', 'Ожидается от 1 до ' + maxCriteria + ' критериев', entry.criteria, 'schema'));
    if (discovery && (!local || files.length || artifacts.length || criteria.length !== 1 || criteria[0]?.type !== 'discovery')) {
      add(new PlanValidationError(field + '.discovery', 'Нужен локальный этап с пустыми files и artifacts и единственным критерием discovery', entry.discovery));
    }
    const checks = criteria.map((check, i) => inspect(()=>{
      const label = field + ".criteria[" + i + "]";
      if (discovery) return { type: 'discovery' };
      if (!local && check?.type === 'advice') return { type: 'advice' };
      if (local && ['compile', 'build', 'launch', 'wrapper'].includes(check?.type)) return { type: check.type };
      if (local && check?.type === 'test' && config.testCommand.trim()) return { type: 'test' };
      if (!local || !check || !['exists', ...artifactChecks].includes(check.type)) {
        const reason = check?.type === 'test' ? 'команда тестирования не задана пользователем' : 'неподдерживаемый тип ' + JSON.stringify(check?.type);
        throw new PlanValidationError(label + '.type', 'Критерий этапа ' + entry.id + ': ' + reason, check?.type);
      }
      const file = byPath.get(key(normalizeField(check.path, root, label + '.path')));
      if (!file) throw new PlanValidationError(label + '.path', 'Критерий вне области этапа ' + entry.id +
        '. Путь ' + JSON.stringify(check.path) + ' отсутствует в files: ' + JSON.stringify(files), check.path);
      if (check.type === 'workbook' && !/\.xlsx$/i.test(file)) {
        throw new PlanValidationError(label + '.path', 'Проверка workbook требует файл .xlsx', check.path);
      }
      if (check.type === 'records') {
        const { target, key: recordKey, required = [], quantity = 'minimum', tolerance = 0 } = check;
        const fieldName = (name) => typeof name === 'string' && /^[\p{L}\p{N}_ -]{1,80}$/u.test(name);
        if (!/\.json$/i.test(file) || !fieldName(recordKey) || !Array.isArray(required) || required.length > 32 ||
            !required.every(fieldName) || !Number.isSafeInteger(target) || target < 1 ||
            !['minimum', 'exact', 'approximate'].includes(quantity) || !Number.isSafeInteger(tolerance) || tolerance < 0 ||
            (quantity === 'approximate' ? tolerance > Math.floor(target / 10) : tolerance !== 0)) {
          throw new PlanValidationError(label, 'Некорректная цель records: укажите JSON, key, required, target, quantity и допустимый tolerance', check);
        }
        return { type: 'records', path: file, key: recordKey, required, target, quantity, tolerance };
      }
      return { type: check.type, path: file,
        ...(check.type === 'contains' ? { text: requiredText(check.text, limits.fragment, label + '.text') } : {}) };
    })).filter(Boolean);
    if (local && !discovery) {
      if (!files.length) add(new PlanValidationError(field + '.files', 'Нужен хотя бы один файл либо этап discovery', entry.files));
      const unchecked = artifacts.filter(file => !checks.some(check => check.path === file && artifactChecks.includes(check.type)));
      if (unchecked.length && criteria.length && checks.length===criteria.length) {
        add(Object.assign(new PlanValidationError(field + '.criteria',
          'Сохрани существующие проверки и добавь критерии для артефактов ' + JSON.stringify(unchecked), criteria),
          { preserveChecks:true }));
      }
    }
    if (!local && (files.length || artifacts.length || checks.length !== 1)) add(new PlanValidationError(field + '.model', 'Внешний этап может вернуть только структурированную рекомендацию', entry.model));
    const contracts = entry.contracts ?? [];
    if (!Array.isArray(contracts) || contracts.length > limits.contracts || (!local && contracts.length)) {
      add(new PlanValidationError(field + '.contracts', 'Ожидается до 12 файловых контрактов локального этапа'));
    }
    const normalizedContracts = (Array.isArray(contracts) && contracts.length<=limits.contracts ? contracts : []).map((contract, i) => inspect(()=>{
      const label = field + '.contracts[' + i + ']';
      if (!contract || !['signature', 'data', 'api'].includes(contract.kind)) {
        throw new PlanValidationError(label, 'Ожидается signature, data или api');
      }
      const file = byPath.get(key(normalizeField(contract.path, root, label + '.path')));
      if (!file) throw new PlanValidationError(label, 'Файл контракта должен быть объявлен в files');
      return { kind: contract.kind, path: file, text: requiredText(contract.text, limits.fragment, label + '.text') };
    })).filter(Boolean);
    if (entry.optionalResearch != null && (typeof entry.optionalResearch !== 'string' || !entry.optionalResearch.trim() ||
        entry.optionalResearch.length > 500 || discovery || artifacts.length || contracts.length ||
        checks.some(check => !['advice', 'exists'].includes(check.type)))) {
      add(new PlanValidationError(field + '.optionalResearch', 'Допустимо только для вспомогательного исследования без обязательных результатов', entry.optionalResearch));
    }
    const invalidGoal = textError(entry.goal);
    if (invalidGoal) add(new PlanValidationError(field + '.goal', 'Нужна непустая цель в пределах 1 МиБ', entry.goal, 'schema'));
    const budgets = {};
    for (const key of ['context', 'output', 'steps']) {
      const value = entry[key] ?? config[key];
      if (!Number.isInteger(value) || value < settingsRanges[key][0] || value > config[key]) add(new PlanValidationError(field + '.' + key, 'Бюджет вне настроек, допустимо от ' + settingsRanges[key][0] + ' до ' + config[key], value));
      budgets[key] = value;
    }
    return {
      id: entry.id, title: inspect(()=>requiredText(entry.title, limits.title, field + '.title')), goal: invalidGoal ? '' : entry.goal.trim(),
      ...(entry.covers !== undefined ? { covers: inspect(()=>list(entry.covers, 12, n => Number.isInteger(n) && n >= 1 && n <= 12, field + '.covers')) } : {}),
      ...(entry.optionalResearch ? { optionalResearch: entry.optionalResearch } : {}),
      model: entry.model, weight, priority: entry.priority, ...(discovery ? { discovery: true } : {}),
      dependencies: (() => {
        if (!Array.isArray(entry.dependencies) || entry.dependencies.length > config.maxTasks) {
          add(new PlanValidationError(field + '.dependencies', 'Ожидается массив ID предшествующих этапов', entry.dependencies));
          return [];
        }
        for (const [i, id] of entry.dependencies.entries()) if (!validId(id)) {
          add(new PlanValidationError(field + '.dependencies[' + i + ']', 'Недопустимый ID зависимости', id));
        }
        return [...new Set(entry.dependencies.filter(validId))];
      })(),
      files, artifacts, criteria: checks, ...(normalizedContracts.length ? { contracts: normalizedContracts } : {}), inputs: inspect(()=>list(entry.inputs ?? [], limits.inputs, (value) => typeof value === 'string' && value.length <= limits.input, field + '.inputs')),
      ...budgets,
    };
  });
  const byId = new Map(tasks.map((task) => [task.id, task]));
  tasks.forEach(({id},index)=>{
    if (validId(id) && tasks.findIndex(other=>other.id===id)!==index) {
      add(new PlanValidationError('tasks[' + index + '].id', 'Идентификаторы этапов должны быть уникальны', id));
    }
  });
  const visited = new Set();
  const active = new Set();
  const positions = new Map(tasks.map((task, index) => [task.id, index]));
  function visit(id) {
    if (visited.has(id)) return;
    active.add(id);
    for (const dependency of byId.get(id).dependencies) {
      const field = 'tasks[' + positions.get(id) + '].dependencies[' + raw.tasks[positions.get(id)].dependencies.indexOf(dependency) + ']';
      if (active.has(dependency)) add(new PlanValidationError(field, 'Циклическая зависимость у ' + dependency, dependency));
      if (!byId.has(dependency)) add(new PlanValidationError(field, 'Неизвестная зависимость ' + dependency, dependency));
      if (!active.has(dependency) && byId.has(dependency)) visit(dependency);
    }
    active.delete(id);
    visited.add(id);
  }
  for (const { id } of tasks) visit(id);
  const decisions = inspect(()=>list(raw.decisions ?? [], limits.decisions, (value) => typeof value === 'string' && value.length <= limits.decision, 'decisions'));
  finish();
  return { tasks, decisions };
}

function chatIntent(goal) {
  const text = goal.trim().replace(/^(?:пожалуйста|please)[,\s]+/iu, '');
  if (/^(?:пожалуйста,?\s+)?(?:продолжи(?:те|ть)?|возобнови(?:те)?|повтори(?:те)?\s+(?:этап|попытку)|continue|resume)(?=$|[\s.!?,:])/iu.test(text)) return 'resume';
  if (/^(?:спасибо|благодарю|thanks|thank you|привет(?:ствую)?|здравствуй(?:те)?|добрый (?:день|вечер)|доброе утро|как дела|что ты умеешь|hello|hi|how are you|what can you do)[.!?\s]*$/iu.test(text)) return 'conversation';
  // Questions about the current environment can require a real observation.
  if (/^(?:что (?:находится|написано|содержится) в |что в |сколько .{0,40} в (?:папке|файле)|what (?:files|is in |is currently ))/iu.test(text)) return 'action';
  if (/^(?:какие файлы|что (?:есть|лежит) в|покажи (?:список )?файл|перечисли файл|(?:создай|запиши|прочитай|открой) (?:один |текстовый )?файл|list (?:the )?files)/iu.test(text)) return 'action';
  if (/^(?:что|как|почему|зачем|кто|объясни|расскажи (?:о|про)|what|how|why|who|explain)(?:\s|[?!,:]|$)/iu.test(text)) return 'question';
  return null;
}

// Classify the turn, never the tools. The catalog and permission checks
// remain the same for every direct action, regardless of subject matter.
function requestRoute(goal, compiledKind) {
  if (compiledKind === 'information') return 'chat';
  if (compiledKind === 'action') return 'action';
  if (['multi-step','development'].includes(compiledKind)) return 'project';
  const kind = chatIntent(goal);
  if (kind === 'resume') return kind;
  if (kind === 'conversation' || kind === 'question') return 'chat';
  // Quoted payloads are data, not a series of instructions.
  const text = goal.trim().replace(/«[^»]*»|„[^“]*“|"[^"\n]*"/gu, '…');
  const sequence = /(?:^|\s)(?:затем|после этого|далее|then|after that)\s/iu.test(text) ||
    /(?:^|\n)\s*1[.)]\s[^\n]*\n\s*2[.)]\s/u.test(text);
  if (sequence || /^(?:построй|составь|подготовь) (?:резервный |проектный )?план(?:\s|[.!?]|$)/iu.test(text)) return 'project';
  if (kind === 'action' || /^(?:исправь|переделай|улучши|fix)\s+[^\n]*\.[a-z0-9]{1,10}(?:\s|$)/iu.test(text)) return 'action';
  if (/(?:реализуй|создай|разработ|заверши|перепиши|мигрируй|собери|подготовь|исправь|build|create|implement|develop|migrate)/iu.test(text) &&
      /(?:проект|приложени|систем|сервис|модул|сайт|бэкенд|backend|website|apk|application|project|service|pipeline)/iu.test(text)) return 'project';
  // Keep the existing question/answer flow for ambiguous repairs and briefs.
  if (/^(?:почини|исправь|переделай|улучши|fix|improve)\s/iu.test(text) ||
      /(?:^|\n)(?:цель|этапы|требования|критерии|техническое задание)\s*:?\s*\n/iu.test(text)) return 'clarify';
  return 'action';
}

function projectIntent(run, text) {
  if (!run?.tasks.length || !['blocked', 'paused', 'running', 'error'].includes(run.status)) return null;
  const kind = chatIntent(text);
  if (kind === 'resume') return kind;
  // A new project submission must pass through the existing plan replacement guard.
  if (shouldPlan(run.config?.mode, text) && /(?:заново|с нуля|новый проект|from scratch|new project)/iu.test(text)) return null;
  if (/^(?:уточнен|ответ|исправлен|поправк|добавь|исправь|требован|используй|вместо|учти|сделай|нужно|не используй|change |add |use )/iu.test(text.trim())) return 'clarify';
  if (kind === 'conversation' || kind === 'question' || /\?\s*$|^\/chat\s/iu.test(text.trim())) return 'chat';
  return 'clarify';
}

function shouldPlan(mode, goal, compiledKind) {
  return requestRoute(goal, compiledKind) === 'project';
}

// Parse the approved (possibly edited) text produced by describeSpec. Keep run.goal verbatim.
function specification(goal = '', kind) {
  const sections = new Map();
  for (const block of goal.replace(/\r\n/g, '\n').split(/\n\n+/)) {
    const [label, ...lines] = block.split('\n');
    if (['Этапы', 'Артефакты', 'Цель', 'Критерии'].includes(label)) sections.set(label, lines);
  }
  const stages = (sections.get('Этапы') || []).filter(line => /^\d+\.\s/.test(line));
  const artifacts = (sections.get('Артефакты') || []).map(line => line.trim().replace(/\\/g, '/'))
    .filter(file => relative(file) && /\.[a-z0-9]{1,12}$/i.test(file) && !/\s/.test(file));
  const objective = sections.get('Цель')?.join(' ') || goal;
  const buildOutputs = artifacts.filter(file => /\.(?:jar|war|apk|aab|exe|dll|so|class|wasm|zip)$/i.test(file));
  const development = kind === 'development' ||
    /(?:разработай|реализуй|запрограммируй|implement|develop)\s/iu.test(objective) ||
    /(?:создай|собери|напиши|build|create|разработка)\s.{0,60}(?:проект|приложени|мод(?:уль|а?\s|$)|код|программ|сервис|project|app|plugin|software)/iu.test(objective);
  return { stages, artifacts, buildOutputs, criteria: sections.get('Критерии') || [], development };
}

function preliminary(task, spec) {
  if (task.discovery) return true;
  if (task.model !== 'local' || (!spec.development && spec.stages.length < 2)) return false;
  const description = [task.id, task.title, task.goal, ...task.artifacts].join(' ');
  const survey = /discovery|обследован|инвентаризац|разведк|исследовани[ея] (?:папки|проекта)|inspect|survey/iu.test(description);
  const documentation = task.artifacts.length > 0 && task.artifacts.every(file => /\.(?:md|rst)$/i.test(file));
  // A dependent deliverable explicitly covering a requirement is not an
  // initial survey. Coverage still requires implementation for development.
  if (!survey && documentation && task.dependencies?.length && task.covers?.length) return false;
  return (survey || spec.development && documentation) &&
    task.artifacts.every(file => /\.(?:md|txt|json|ya?ml|html?)$/i.test(file) &&
      (spec.development && spec.stages.length > 1 || !spec.artifacts.includes(file)));
}

function checkCoverage(run, tasks, continuation = false) {
  const spec = run.specification;
  const execution = tasks.filter(task => !preliminary(task, spec));
  if (!continuation && !execution.length) return;
  const fail = (message, details) => { throw Object.assign(new Error(message), { field: 'tasks', code: 'INVALID_PLAN', ...details }); };
  if ((continuation || spec.development) && !execution.some(task => task.model === 'local')) fail('После обследования нужны этапы выполнения.');
  if (spec.stages.length) {
    const covered = new Set(execution.flatMap((task, index) => task.covers ?? [index + 1]));
    for (const task of execution) {
      const index = task.covers?.findIndex(number => number > spec.stages.length);
      if (index >= 0) {
        const value = task.covers[index];
        throw Object.assign(new PlanValidationError('tasks[' + tasks.indexOf(task) + '].covers[' + index + ']',
          'Номер ' + value + ' отсутствует в ТЗ. Допустимы номера 1–' + spec.stages.length, value), { code: 'INVALID_PLAN' });
      }
    }
    const missing = spec.stages.filter((stage, index) => !covered.has(index + 1));
    if (missing.length) {
      const missingStages = spec.stages.flatMap((_, i) => covered.has(i + 1) ? [] : [i + 1]);
      const preliminaryIndexes = tasks.flatMap((task, i) => execution.includes(task) ? [] : [i]);
      fail('План не охватывает этапы ТЗ: ' + missing.join('; '), {
        stopReason:'missing-stage-coverage', value:{missingStages, preliminaryIndexes},
        expected:'Добавь исполнение пунктов ТЗ ' + missingStages.join(', ') +
          ' и укажи их номера в covers соответствующих задач. Сохрани остальные пункты и проверки.' +
          (preliminaryIndexes.length ? ' Предварительные задачи не учитываются: ' +
            preliminaryIndexes.map(i=>'tasks[' + i + ']').join(', ') + '.' : '')
      });
    }
  }
  const outputs = execution.flatMap(task => task.artifacts);
  const declared = tasks.flatMap(task => task.artifacts);
  if (continuation) declared.push(...run.tasks.flatMap(task => task.artifacts));
  const missing = spec.artifacts.filter(file => !declared.includes(file) && !spec.buildOutputs.includes(file));
  if (missing.length) fail('В плане отсутствуют конечные артефакты ТЗ: ' + missing.join(', '));
  if (outputs.some(file => spec.buildOutputs.includes(file))) {
    fail('Бинарный результат должна создать сборка. Укажите в artifacts исходники, а не скомпилированный файл.');
  }
  const complex = spec.stages.length || continuation || execution.length < tasks.length;
  if (spec.development && complex && !outputs.some(file => !/\.(?:md|txt|rst)$/i.test(file))) {
    fail('Для разработки нужны проверяемые файлы реализации. Одного отчёта недостаточно.');
  }
}

function plannerPrompt(project, providerIds, hasTestCommand) {
  return [
    'Разбей исходную цель на небольшие действия с независимыми проверками. Верни только JSON.',
    'Форма: {"decisions":[],"tasks":[{"id":"id","title":"...","goal":"...","priority":3,"weight":1,"model":"local","dependencies":[],"inputs":[],"files":["file.txt"],"artifacts":["file.txt"],"criteria":[{"type":"changed","path":"file.txt"}]}]}',
    'Сохрани все этапы, зависимости, критерии и конечные артефакты исходного ТЗ. Не более maxTasks действий. При stageCount > 0 укажи covers для каждого исполняемого действия. Это номера из раздела «Этапы» от 1 до stageCount, до 12 номеров в диапазоне 1–12. Охвати все пункты без учёта предварительного обследования. Отчёт об обследовании является промежуточным результатом разработки.',
    'Сборочные файлы (JAR, APK, EXE и другие бинарные результаты) должна создавать разрешённая команда проверки. Не записывай их как текст. В artifacts указывай исходники.',
    'Только вспомогательному исследованию без артефактов и контрактов (критерий advice или exists) можно задать optionalResearch — строку с конкретным запасным способом для зависимого локального этапа. Обязательные этапы ТЗ пропускать нельзя.',
    'id уникален, до 64 латинских букв, цифр, _ и -, начинается с буквы или цифры. inputs до ' + limits.inputs + ' строк по ' + limits.input + ' символов, decisions до ' + limits.decisions + ' строк по ' + limits.decision + '. contracts до ' + limits.contracts + ', text в contracts и contains до ' + limits.fragment + ' символов.',
    'title до ' + limits.title + ' символов, priority целое 1–' + limits.priority + ', goal содержит полную цель этапа. Не дублируй всё ТЗ в каждом этапе.',
    'weight — относительный вес результата от 1 до ' + limits.weight + '. Используй больший вес для этапов с более существенным результатом.',
    'Локальные инструменты читают рабочую папку проекта и записывают только перечисленные артефакты. Поддерживаемые проверки: exists, changed, contains (text), json, javascript (синтаксис скрипта). Для создания или изменения используй changed. ',
    'Отдельные критерии без path для явно обязательных результатов: compile (компиляция), build (сборка), wrapper (Gradle Wrapper), launch (запуск). Не заменяй эти проверки наличием исходников. Для документации они не нужны.',
    hasTestCommand ? 'Используй {"type":"test"} для проверки командой, заданной пользователем. Перечисляй в files входы тестирования.' : '',
    'files и artifacts — массивы строк. Каждый путь artifacts и файлового criteria должен совпадать с элементом files того же этапа. Используй относительные пути с /, без .., абсолютных путей, шаблонов и каталогов. criteria — массив объектов type/path, а для contains добавь text.',
    'Для зависимых компонентов укажи contracts: [{kind:"signature"|"data"|"api",path:"файл из files",text:"точный фрагмент исходника"}]. Потребители должны соблюдать эти контракты. Перечисляй в artifacts все файлы, которые план создаёт или меняет.',
    criteriaRule,
    'В files до ' + limits.files + ' конкретных файлов, в artifacts до ' + limits.artifacts + '. Пути пишутся строками и совпадают буквально; например app/src/main/AndroidManifest.xml. Запрещены app/src/** и корневые каталоги.',
    'Для проверяемой количественной цели используй records для массива JSON-объектов: path, key (уникальный ID), required (обязательные поля), target, quantity:minimum/exact/approximate, tolerance. Допуск допустим только для явно приблизительной цели пользователя (до 10%). Записи сохраняются партиями через data.merge. Для итогового XLSX используй workbook.',
    'dependencies — массив существующих id, без ссылки на себя и без циклов. Не используй названия этапов вместо ID.',
    'Если точные файлы ещё неизвестны, верни только локальный этап обследования: discovery:true, files:[], artifacts:[], criteria:[{"type":"discovery"}]. Исполнитель прочитает проект и предложит конкретные пути. После обследования планировщик составит этапы и проверит область записи.',
    'Опиши проверку наблюдаемым состоянием файла. Не выдумывай файлы, особенно в существующем Android-проекте. Глубина декомпозиции — один уровень.',
    'Доступные внешние модели для текстовых консультаций: ' + (providerIds.join(', ') || 'нет') +
      '. У внешнего этапа files и artifacts пусты, единственный критерий {"type":"advice"}.',
    'Не изменяй ограничения пользователя. Проект: ' + project,
  ].join('\n');
}

// Only reopen a legacy tool-failure loop once, on explicit recheck/resume.
// Do not clear approval, security or budget blockers.
function legacyToolStop(task) {
  return task?.status === 'blocked' && !task.blocker && !task.runtimeRechecked &&
    !task.stageCapabilities?.runtimeContract &&
    (['PROJECT_NO_PROGRESS','SEMANTIC_LOOP'].includes(task.diagnostic?.code) ||
      ['same-action-repeated','action-cycle','semantic-loop'].includes(task.diagnostic?.reason)) &&
    task.progressDiagnostics?.slice(-6).some(r => r.tools?.some(t => t.outcome === 'error' && t.code === 'TOOL_ERROR'));
}

function taskInput(run, task) {
  return {
    goal: run.goal,
    constraints: run.constraints,
    project: run.project,
    decisions: run.decisions,
    task: { id: task.id, title: task.title, goal: task.goal, files: task.files, inputs: task.inputs,
      artifacts: task.artifacts, criteria: task.criteria, contracts: task.contracts || [] },
    dependencies: run.tasks.filter((item) => task.dependencies.includes(item.id)).map(({ id, result, artifacts, contracts, criteria }) => ({ id, result, artifacts, contracts: contracts || [], criteria })),
    previousError: task.error, verificationError: task.verificationError,
    updates: run.updates || [],
    alternatives: run.tasks.filter(item => item.status === 'skipped' && task.dependencies.includes(item.id))
      .map(item => ({ id: item.id, reason: item.error, strategy: item.optionalResearch })),
  };
}

function createOrchestrator({ store, plan, execute, recover, verify, baseline, revalidate, integrate, prepare, failure = (error) => ({ message: String(error.message), code: error.code }), changed = () => {} }) {
  const active = new Map();
  const settled = task => task.status === 'done' || task.status === 'skipped';
  const deadlines = new WeakMap();
  const save = (run, previous, checkpoint) => {
    run.lastActivityAt = Date.now();
    const clock = deadlines.get(run);
    if (clock) {
      const waiting = run.activity?.kind === 'approval' || run.tasks.some(t => t.activity?.kind === 'approval');
      if (waiting && !run.approvalSince) {
        run.approvalSince = run.lastActivityAt;
        clearTimeout(clock.timer);
      } else if (!waiting && run.approvalSince) {
        run.backgroundDeadlineAt += Math.max(0, run.lastActivityAt - run.approvalSince);
        delete run.approvalSince;
        clock.arm();
      }
    }
    if (checkpoint !== undefined && store.commitCheckpoint) store.commitCheckpoint(run, checkpoint);
    else if (store.commitRuntime) store.commitRuntime(run, previous);
    else if (run.lane !== 'chat') store.saveOrchestration(run);
    changed(run.convId);
  };
  // A callback belongs to one invocation, including checks before/after a stage.
  // Never allow late events to publish a new revision after that invocation exits.
  async function tracked(run, invoke) {
    const owner = active.get(run.convId);
    let open = true;
    try {
      return await invoke(() => { if (open && owner && active.get(run.convId) === owner) save(run); });
    } finally { open = false; }
  }
  function stopClock(run, now = Date.now()) {
    if (!run.activeSince) return;
    run.elapsedMs = (run.elapsedMs || 0) + Math.max(0, now - run.activeSince);
    delete run.activeSince;
  }

  const canRetry = (run, task) => task.attempts - (task.retryFrom || 0) < run.config.attempts;
  function pause(task, recoverable) {
    task.recoverable = recoverable && task.model === 'local';
    task.status = 'paused';
    task.error = 'Работа прервана. Сохранена последняя контрольная точка.';
  }

  function restore(run) {
    if (!run || !Array.isArray(run.tasks)) return run;
    if (run.lane === 'chat') {
      if (run.status === 'running') {
        stopClock(run, run.lastActivityAt);
        run.status = 'paused';
        delete run.activity;
      }
      return run;
    }
    run.specification ??= specification(run.goal);
    for (const task of run.tasks) task.preliminary = preliminary(task, run.specification);
    if (run.status === 'done' && run.tasks.length && run.tasks.every(task => task.preliminary)) {
      run.status = 'paused';
      run.progressRevision = 'Завершено только обследование. Продолжите план для выполнения исходного задания.';
      delete run.integration;
    }
    let interrupted = run.status === 'running' || run.status === 'planning';
    for (const task of run.tasks) {
      if (task.status === 'blocked' && !task.blocker && awaitingApproval(task.diagnostic?.code)) {
        task.blocker = require('./task-blockers').blocker(
          task.diagnostic.code === 'TERMINAL_SCOPE' ? 'terminal' : 'approval',
          task.error || 'Действие требует разрешения проекта');
      }
      if (!['running', 'verifying'].includes(task.status)) continue;
      interrupted = true;
      delete task.activity;
      pause(task, true);
    }
    if (interrupted) {
      for (const event of run.consultations || []) {
        if (event.status === 'Запрос отправляется') {
          event.status = 'Ответ неизвестен после прерывания';
          event.failed = true;
        } else if (event.status === 'Передано исполнителю') {
          event.status = 'Проверка прервана';
        }
      }
      stopClock(run, run.lastActivityAt || run.activeSince);
      if (run.integration?.status === 'verifying') delete run.integration;
      delete run.activity;
      run.status = 'paused';
    }
    return run;
  }

  // Startup owns interrupted-work recovery. Observing progress must never
  // advance a revision or publish another project:changed event.
  for (const id of store.runtimeIds?.() || []) {
    for (const snapshot of [store.getOrchestration(id), store.getAgentRun(id)]) {
      if (!snapshot) continue;
      const before = JSON.stringify(snapshot);
      restore(snapshot);
      if (JSON.stringify(snapshot) !== before) store.commitRuntime(snapshot, snapshot);
    }
  }
  function get(convId) {
    const run = store.getOrchestration(convId);
    return active.has(convId) || store.runtimeIds ? run : restore(run);
  }
  function current(convId) {
    const owner = active.get(convId);
    if (owner?.agent) return owner.agent.lane === 'chat' ? store.getAgentRun?.(convId) ?? owner.agent : get(convId);
    const project = get(convId);
    const chat = store.getAgentRun?.(convId);
    return !owner && chat && (!project || chat.lastActivityAt > project.lastActivityAt &&
      ['done','answered','cancelled','error'].includes(project.status)) ? chat : project;
  }

  async function start({ convId, taskId, workspaceId, submissionId, goal, intentKind, constraints = '', config, providers, signal, root, workspaceKind, thinking, level, plannerUnavailable, plannerRequested }) {
    if (active.has(convId)) throw new Error('Проект уже выполняется');
    const previous = get(convId);
    if (previous?.tasks.length && !['done', 'cancelled'].includes(previous.status)) {
      throw Object.assign(new Error('Предыдущий план уже сохранён'), { code: 'PROJECT_PLAN_EXISTS', operation: 'project.submit' });
    }
    config = settings(config);
    const invalidGoal = textError(goal);
    if (invalidGoal) throw new Error(invalidGoal);
    const intent = submissionId && store.getIntent?.(convId);
    const ledger = submissionId && previous?.submissionId===submissionId ? previous :
      intent?.submitted && intent.workspaceId===workspaceId && intent.recovery?.id===submissionId ? intent.recovery : {};
    const run = { id: taskId || randomUUID(), convId, workspaceId, workspaceKind, root, goal, specification: specification(goal, intentKind),
      constraints: typeof constraints === 'string' ? constraints.slice(0, 4000) : '', project: config.project,
      ...(level ? {level:require('./generation').levelOf(level)} : {}),
      thinking: ['on', 'off'].includes(thinking) ? thinking : 'auto',
      config, providers, plannerRequested: plannerRequested || config.planner, ...(plannerUnavailable ? { plannerUnavailable } : {}), startedAt: Date.now(), activeSince: Date.now(), status: 'planning', tasks: [], decisions: [], errors: [], submissionId,
      ...(ledger && ledger===previous && previous.workspaceId===workspaceId && previous.root===root &&
        previous.goal===goal && previous.constraints===constraints && previous.repairDraft && config.planner==='local'
        ? {repairDraft:previous.repairDraft} : {}),
      localTokens:ledger.localTokens || 0, consultations:ledger.consultations, actions:ledger.actions,
      escalationDecisions:ledger.escalationDecisions, providerRequests:ledger.providerRequests || 0,
      providerTokens:ledger.providerTokens || 0, providerTokenReports:ledger.providerTokenReports || 0 };
    active.set(convId, { jobs: new Map() });
    try {
      save(run, previous);
    } catch (error) {
      active.delete(convId);
      throw error;
    }
    try {
      const response = await tracked(run, persist => plan(run, signal, persist));
      signal?.throwIfAborted();
      const validated = validatePlan(response, config, providers, root);
      checkCoverage(run, validated.tasks);
      for (const task of validated.tasks) task.preliminary = preliminary(task, run.specification);
      run.decisions = validated.decisions;
      run.tasks = validated.tasks.map((task) => ({ ...task, status: 'pending', attempts: 0, tokens: 0, durationMs: 0 }));
      run.status = 'paused';
      if (config.mode === 'autonomous') run.backgroundActive = true;
    } catch (error) {
      run.status = signal?.aborted ? 'paused' : 'error';
      if (!signal?.aborted) {
        run.diagnostic = failure(error, error?.phase || 'local-planner', run);
        run.errors.push(run.diagnostic.message);
      }
    } finally {
      active.delete(convId);
      stopClock(run);
      save(run);
    }
    return run;
  }

  // A fallback is another executor of the same submission, never another plan.
  async function agentTurn(convId, projectId, execute, continuing = false) {
    if (active.has(convId)) throw new Error('Проект уже выполняется');
    const previous = !projectId && store.getAgentRun?.(convId);
    const run = projectId ? get(convId) : continuing && ['paused','error'].includes(previous?.status) ? previous :
      { id: randomUUID(), lane:'chat', convId, tasks: [], errors: [], startedAt: Date.now() };
    if (projectId && (run?.id !== projectId || run.tasks.length ||
        !(run.status === 'error' || run.executor === 'agent' && run.status === 'paused'))) {
      throw new Error('Состояние проекта изменилось. Откройте актуальный план.');
    }
    if (!projectId && projectIntent(get(convId),'Продолжи')) throw new Error('Продолжите существующий план проекта');
    const owner = { agent: run, jobs: new Map() };
    active.set(convId, owner);
    const persist = () => {
      if (active.get(convId) !== owner) return;
      save(run, run.runtimeRevision == null ? (projectId ? run : previous) : undefined);
    };
    let result;
    try {
      if (run.diagnostic) {
        run.planningDiagnostic ??= run.diagnostic;
        run.errors = run.errors.filter(e => e !== run.diagnostic.message);
        delete run.diagnostic;
      }
      delete run.waitingForApproval;
      run.executor = 'agent';
      run.status = 'running';
      run.activeSince = Date.now();
      run.activity = { kind: 'preparing' };
      persist();
      result = await execute(run, persist, state => {
        if (active.get(convId) !== owner) throw Object.assign(new Error('Задача уже завершена'), { code:'STALE_RUNTIME' });
        save(run, undefined, state);
      });
      return result;
    } catch (error) {
      run.diagnostic = failure(error, 'stage-execution', run);
      throw error;
    } finally {
      stopClock(run);
      delete run.activity;
      if (result?.diagnostic && !result.ok && !result.resumable) run.diagnostic = result.diagnostic;
      if (result?.stopReason === 'approval-required') run.waitingForApproval = true;
      run.status = result?.aborted || result?.resumable ? 'paused' : result?.ok ? 'answered' : 'error';
      active.delete(convId);
      if (run.runtimeRevision != null || !store.commitRuntime) save(run, undefined, run.status === 'answered' ? null : undefined);
    }
  }

  async function work(run, task, signal, projectSignal) {
    task.startedAt = Date.now();
    task.firstStartedAt ??= task.startedAt;
    delete task.activity;
    if (task.verifiedChecks?.length) run.progressRevision = 'Этап повторяется. Результаты промежуточных проверок будут подтверждены заново.';
    delete task.verifiedChecks;
    const previousError = task.error;
    task.error = null;
    delete task.diagnostic;
    delete task.blocker;
    task.status = 'running';
    delete task.cancelInitiator;
    task.attempts++;
    delete task.recoverable;
    delete task.verificationPending;
    save(run);
    const cancelled = () => signal.aborted;
    let phase = 'stage-start';
    try {
      if (!task.baseline || task.scopeExpanded) {
        task.baseline = { ...await baseline(run, task), ...task.baseline };
        delete task.scopeExpanded;
      }
      save(run);
      phase = 'stage-execution';
      const revision = run.updates?.length || 0;
      const attempt = task.attempts;
      const response = await execute(run, task, { ...taskInput(run, task), previousError }, signal, () => {
        if (active.get(run.convId)?.run === run && task.status === 'running' && task.attempts === attempt) save(run);
      });
      if (cancelled()) return;
      task.tokens += response.tokens || 0;
      if (task.model === 'local' && revision !== (run.updates?.length || 0)) {
        task.status = 'pending';
        task.retryFrom = task.attempts;
        return;
      }
      task.status = 'verifying';
      task.verificationPending = response.progress === true;
      if (response.finding) task.pendingFinding = response.finding;
      save(run);
      phase = 'stage-verification';
      const result = await tracked(run, persist => verify(run, task, response, signal, persist));
      if (cancelled()) return;
      task.result = result;
      delete task.verificationError;
      delete task.pendingFinding;
      task.error = null;
      delete task.diagnostic;
      delete task.blocker;
      task.status = 'done';
      delete task.verificationPending;
      task.completedAt = Date.now();
      settle(run, task, 'Этап проверен');
    } catch (error) {
      const detail = error?.checkpoint;
      if (detail) {
        if (detail.observations) task.checkpoint = detail.observations;
        if (detail.tokens) task.tokens += detail.tokens;
      }
      if (!cancelled()) {
        if (error.code === 'PROJECT_INPUT_CHANGED') {
          task.status = 'pending';
          task.retryFrom = task.attempts;
          return;
        }
        settle(run, task, 'Этап не прошёл проверку');
        if (recover && task.model === 'local' && !error.blocker && !awaitingApproval(error.code) &&
            run.config.mode === 'autonomous' && !['ACCESS_DENIED','PROJECT_BUDGET','LLM_GENERATION_BUDGET','ENGINE_AUTH_REQUIRED','EFFECT_UNKNOWN'].includes(error.code)) {
          const advice = await tracked(run, persist => recover(run, task, phase, error, signal, persist));
          if (cancelled()) return;
          if (advice) {
            task.error = failure(error, phase, run).message;
            task.status = 'pending';
            return;
          }
        }
        if (error.blocker) task.blocker = error.blocker;
        task.diagnostic = failure(error, phase, run);
        task.error = task.diagnostic.message;
        if (!awaitingApproval(error.code)) run.errors.push({ task: task.id, error: task.error, at: Date.now() });
        if (run.errors.length > 100) run.errors.shift();
        task.status = !error.blocker && !awaitingApproval(error.code) && !['ACCESS_DENIED', 'PROJECT_BUDGET', 'LLM_GENERATION_BUDGET', 'ENGINE_AUTH_REQUIRED', 'PROJECT_NO_PROGRESS', 'SEMANTIC_LOOP'].includes(error.code) && !['llm-error', 'same-action-repeated', 'action-cycle', 'generation-loop'].includes(error.stopReason) && task.model === 'local' && canRetry(run, task) ? 'pending' : 'blocked';
      }
    } finally {
      if (cancelled()) {
        task.cancelInitiator = signal.reason?.name === 'TimeoutError' ? 'project-deadline' :
          signal.reason?.code === 'STAGE_PAUSE' ? 'stage-pause' :
          signal.reason?.code === 'PROJECT_CONTROL' ? 'project-control' : 'caller';
        pause(task, projectSignal?.aborted);
      }
      delete task.activity;
      task.durationMs += Date.now() - task.startedAt;
      save(run);
    }
  }

  async function checkBlocked(run, task, signal, probes) {
    if (!prepare) return null;
    try {
      return await tracked(run, persist => prepare(run, task, signal, probes, persist));
    } catch (error) {
      signal?.throwIfAborted();
      return error.blocker || require('./task-blockers').blocker('approval',
        'Рабочая директория или разрешения проекта недоступны', { permission: error.operation || 'read' });
    }
  }

  function useAlternative(run, task) {
    if (task.status !== 'blocked' || !task.optionalResearch || task.covers?.length) return false;
    const consumers = run.tasks.filter(item => item.dependencies.includes(task.id));
    if (!consumers.length || !consumers.every(item => item.model === 'local' && item.artifacts.length && !item.optionalResearch)) return false;
    // Explicit specification stages still need a mandatory owner for every objective.
    if (run.specification.stages.length && !run.specification.stages.every((_, index) =>
      run.tasks.some(item => !item.optionalResearch && !item.preliminary && item.covers?.includes(index + 1)))) return false;
    task.status = 'skipped';
    delete task.blocker;
    run.progressRevision = task.title + ' · выбран запасной способ: ' + task.optionalResearch;
    return true;
  }

  function dependenciesDone(run, task) {
    return task.dependencies.every(id => run.tasks.some(candidate => candidate.id === id && settled(candidate)));
  }

  function clearPreflight(task) {
    task.status = 'pending';
    task.error = null;
    delete task.blocker;
    delete task.preflightBlocked;
    delete task.diagnostic;
  }

  async function preflight(run, task, signal, probes) {
    const problem = await checkBlocked(run, task, signal, probes);
    if (!problem) {
      if (task.preflightBlocked) clearPreflight(task);
      return true;
    }
    task.status = 'blocked';
    task.error = problem.reason;
    task.blocker = problem;
    task.preflightBlocked = true;
    return false;
  }

  async function recheck(convId, signal) {
    if (active.has(convId)) throw new Error('Проверка уже выполняется или проект активен');
    const run = restore(get(convId));
    if (!run?.tasks.length || run.status === 'cancelled') throw new Error('Нет плана для проверки');
    active.set(convId, { jobs: new Map() });
    try {
      const probes = new Map();
      let resolved = false;
      for (const task of run.tasks) {
        signal?.throwIfAborted();
        if (task.status !== 'pending' && !(task.status === 'blocked' && (task.blocker || legacyToolStop(task) || task.progressStop?.cause === 'arguments'))) continue;
        if (!dependenciesDone(run, task)) {
          // Older releases persisted speculative denials before a producer could create its outputs.
          if (task.preflightBlocked) clearPreflight(task);
          continue;
        }
        const wasBlocked = task.status === 'blocked';
        if (await preflight(run, task, signal, probes) && wasBlocked && task.status === 'pending') resolved = true;
      }
      if (prepare && run.config.mode === 'autonomous' && run.integration?.blocker) {
        const problem = await checkBlocked(run, null, signal, probes);
        if (problem) run.integration = { status: 'blocked', code: problem.code, error: problem.reason, blocker: problem };
        else {
          resolved = true;
          delete run.integration;
        }
      }
      if (resolved) {
        run.readinessResolved = true;
        if (!run.tasks.some(t => t.status === 'blocked') && run.integration?.status !== 'blocked' &&
            ['error', 'blocked'].includes(run.status)) run.status = 'paused';
      }
      save(run, run);
      return run;
    } finally { active.delete(convId); }
  }

  function checkCommand(convId, expected, stopping = false) {
    const run = get(convId);
    if (expected && (expected.convId !== convId || expected.id !== run?.id ||
        !stopping && expected.runtimeRevision !== run?.runtimeRevision)) {
      throw Object.assign(new Error('План изменился. Обновите состояние перед повтором команды.'), {code:'STALE_RUNTIME'});
    }
    return run;
  }

  async function resume(convId, signal = new AbortController().signal, expected) {
    if (active.has(convId)) throw new Error('Проект уже выполняется');
    const run = checkCommand(convId, expected);
    if (!run?.tasks.length || run.status === 'cancelled') throw new Error('Нет плана для продолжения');
    await recheck(convId, signal);
    if (active.has(convId)) throw new Error('Проект уже выполняется');
    const running = new Map();
    const latest = get(convId);
    if (latest?.id !== run.id || latest.status === 'cancelled') throw new Error('Состояние проекта изменилось');
    Object.assign(run, latest);
    const autonomous = run.config.mode === 'autonomous';
    const deadlineAt = autonomous && (run.backgroundDeadlineAt ?? Date.now() + (run.config.wallMinutes ?? defaults.wallMinutes) * 60000);
    const remaining = deadlineAt ? deadlineAt - Date.now() : 0;
    const controller = new AbortController();
    const deadline = autonomous ? controller.signal : null;
    if (deadline) {
      signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const expire = () => controller.abort(new DOMException('Лимит времени проекта', 'TimeoutError'));
      const clock = { arm() {
        clearTimeout(clock.timer);
        const left = run.backgroundDeadlineAt - Date.now();
        if (left <= 0) expire();
        else clock.timer = setTimeout(expire, left);
      } };
      deadlines.set(run, clock);
      if (remaining <= 0 && !run.approvalSince) expire();
    }
    active.set(convId, { run, jobs: running });
    try {
      if (autonomous) {
        run.backgroundActive = true;
        run.backgroundDeadlineAt = deadlineAt + (run.approvalSince ? Math.max(0, Date.now() - run.approvalSince) : 0);
        delete run.approvalSince;
        deadlines.get(run).arm();
        delete run.stopReason;
        save(run);
      }
      for (const task of run.tasks.filter(({ status }) => !signal?.aborted && status === 'done')) {
        try { await revalidate(run, task); }
        catch (error) {
          task.status = 'blocked';
          delete task.verifiedChecks;
          run.progressRevision = 'Подтверждённый результат изменился. Этап требует повторной проверки.';
          task.diagnostic = failure(error, 'recovery', run);
          task.error = task.diagnostic.message;
        }
      }
      for (const task of run.tasks.filter((item) => item.status === 'paused' && item.recoverable)) {
        if (signal?.aborted || !dependenciesDone(run, task)) continue;
        try {
          if (!task.verificationPending || !task.baseline) {
            task.status = canRetry(run, task) ? 'pending' : 'blocked';
            continue;
          }
          const result = await tracked(run, persist => verify(run, task, { progress: true, finding: task.pendingFinding }, signal, persist));
          if (signal?.aborted) break;
          task.result = result;
          delete task.pendingFinding;
          delete task.diagnostic;
          delete task.blocker;
          delete task.recoverable;
          delete task.cancelInitiator;
          task.status = 'done';
          task.error = null;
          delete task.activity;
          delete task.verificationPending;
          task.completedAt = Date.now();
          task.error = null;
        } catch (error) {
          if (error.blocker) task.blocker = error.blocker;
          task.diagnostic = failure(error, 'stage-verification', run);
          task.error = task.diagnostic.message;
          if (!signal?.aborted) task.status = !error.blocker && !awaitingApproval(error.code) && error.code !== 'ACCESS_DENIED' && canRetry(run, task) ? 'pending' : 'blocked';
        }
      }
      run.status = 'running';
      delete run.readinessResolved;
      delete run.activity;
      run.activeSince = Date.now();
      run.startedAt ??= run.activeSince;
      save(run);
      const probes = new Map();
      let continuationTried = false;
      while (!signal?.aborted) {
        for (const task of run.tasks) {
          if (useAlternative(run, task)) save(run);
        }
        const ready = run.tasks.filter((task) => task.status === 'pending' &&
          dependenciesDone(run, task))
          .sort((a, b) => b.priority - a.priority);
        for (const task of ready) {
          const runningTasks = [...running.values()];
          const limit = task.model === 'local' ? 1 : run.config.parallel;
          const sameKind = runningTasks.filter((job) => (job.task.model === 'local') === (task.model === 'local')).length;
          if (sameKind >= limit) continue;
          if (!await preflight(run, task, signal, probes)) {
            useAlternative(run, task);
            save(run);
            continue;
          }
          if (signal?.aborted) break;
          const controller = new AbortController();
          const job = { task, controller };
          running.set(task.id, job);
          const cancellation = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
          job.promise = work(run, task, cancellation, signal).finally(() => running.delete(task.id));
        }
        if (!running.size) {
          if (ready.some(task => task.status === 'skipped')) continue;
          const discovery = run.tasks.findLast((task) => task.preliminary && task.status === 'done');
          if (continuationTried || !discovery || run.tasks.some((task) => !task.preliminary && task.model === 'local') || !run.tasks.every(({ status }) => status === 'done')) break;
          continuationTried = true;
          try {
            if (run.tasks.length >= run.config.maxTasks) throw new Error('В бюджете плана нет места для этапа выполнения.');
            const response = await tracked(run, persist => plan(run, signal, persist, { discovery }));
            signal?.throwIfAborted();
            const extension = validatePlan(response, { ...run.config, maxTasks: run.config.maxTasks - run.tasks.length }, run.providers, run.root);
            if (extension.tasks.some((task) => task.discovery || run.tasks.some(({ id }) => id === task.id)) ||
                !extension.tasks.some(({ model }) => model === 'local')) throw new Error('Продолжение должно содержать новые этапы выполнения с уникальными ID.');
            checkCoverage(run, extension.tasks, true);
            run.tasks.push(...extension.tasks.map((task) => ({ ...task, preliminary: preliminary(task, run.specification), dependencies: [...task.dependencies, discovery.id],
              status: 'pending', attempts: 0, tokens: 0, durationMs: 0 })));
            run.decisions = [...run.decisions, ...extension.decisions].slice(-20);
            run.progressRevision = 'Обследование завершено. Добавлены этапы выполнения.';
            delete run.integration;
            save(run);
            continue;
          } catch (error) {
            if (!signal?.aborted) {
              const diagnostic = failure(error, error.phase || 'local-planner', run);
              run.integration = { status: 'blocked', code: 'PLAN_CONTINUATION_FAILED', error: diagnostic.message || error.message, diagnostic,
                blocker: { code: 'PLAN_CONTINUATION_FAILED', reason: 'Не удалось построить продолжение после обследования.',
                  action: 'Повторите выполнение или уточните план в редакторе.', settings: 'project-plan' } };
            }
            break;
          }
        }
        await Promise.race([...running.values()].map(({ promise }) => promise));
      }
      if (!signal?.aborted && run.integration?.code !== 'PLAN_CONTINUATION_FAILED' && integrate && run.tasks.every(settled)) {
        try {
          const previousIntegration = run.integration;
          run.integration = { ...previousIntegration, status: 'verifying' };
          save(run);
          run.integration = { status: 'done', ...await tracked(run, persist => integrate(run, signal, persist)) };
        } catch (error) {
          run.integration = { status: 'blocked', code: error.code, blocker: error.blocker, error: String(error.message).slice(0, 400) };
        }
      }
    } catch (error) {
      for (const { controller } of running.values()) controller.abort();
      throw error;
    } finally {
      delete active.get(convId).run;
      await Promise.allSettled([...running.values()].map(({ promise }) => promise));
      active.delete(convId);
      stopClock(run);
      delete run.backgroundActive;
      clearTimeout(deadlines.get(run)?.timer);
      deadlines.delete(run);
      delete run.approvalSince;
      delete run.backgroundDeadlineAt;
      if (deadline?.aborted) run.stopReason = 'time-limit';
      run.status = !signal?.aborted && run.tasks.some(task => !task.preliminary) && run.tasks.every(settled) &&
        (!integrate || run.integration?.status === 'done') ? 'done' :
        signal?.aborted || run.tasks.some((task) => task.status === 'paused') ? 'paused' : 'blocked';
      save(run);
    }
    return run;
  }

  function edit(convId, input) {
    if (active.has(convId)) throw new Error('Приостановите проект перед редактированием');
    const run = get(convId);
    if (!run || run.status === 'cancelled') throw new Error('Нет плана для редактирования');
    const plan = validatePlan(input, run.config, run.providers, run.root);
    checkCoverage(run, plan.tasks);
    const appended = new Set();
    for (const previous of run.tasks.filter(({ attempts }) => attempts > 0)) {
      const task = plan.tasks.find(({ id }) => id === previous.id);
      if (!task) throw new Error('Начатый этап нельзя удалить');
      for (const key of Object.keys(task)) {
        if (['priority', 'weight'].includes(key) || JSON.stringify(task[key]) === JSON.stringify(previous[key])) continue;
        if (previous.status === 'blocked' && previous.model === 'local' && ['files', 'artifacts', 'criteria'].includes(key) &&
            previous[key].length < task[key].length &&
            JSON.stringify(previous[key]) === JSON.stringify(task[key].slice(0, previous[key].length))) {
          appended.add(task.id);
          continue;
        }
        throw new Error('У начатого этапа разрешено менять только приоритет. У заблокированного локального этапа можно дополнить область и критерии.');
      }
    }
    run.tasks = plan.tasks.map((task) => {
      const previous = run.tasks.find(({ id }) => id === task.id);
      if (appended.has(task.id)) return { ...previous, ...task, scopeExpanded: true };
      return previous?.attempts ? { ...previous, priority: task.priority, weight: task.weight } :
        { ...task, status: 'pending', attempts: 0, tokens: 0, durationMs: 0 };
    });
    for (const task of run.tasks) task.preliminary = preliminary(task, run.specification);
    delete run.executor;
    run.decisions = plan.decisions;
    if (['PLAN_CONTINUATION_FAILED', 'PLAN_REVIEW_REQUIRED'].includes(run.integration?.code)) delete run.integration;
    if (run.diagnostic?.code === 'INVALID_PLAN') {
      run.errors = run.errors.filter((error) => error !== run.diagnostic.message);
      delete run.diagnostic;
    }
    run.progressRevision = 'План изменён. Прогресс пересчитан с учётом этапов и их весов.';
    run.status = 'paused';
    save(run);
    return run;
  }

  function setIntegrationCommand(convId, command) {
    if (active.has(convId)) return;
    const run = get(convId);
    if (!run || !['blocked', 'paused'].includes(run.status)) return;
    run.config.testCommand = settings({ ...run.config, testCommand: command }).testCommand;
    save(run);
  }

  function setProgressLimits(convId, input) {
    if (active.has(convId)) return;
    const run = get(convId);
    if (!run?.tasks.length || !['blocked', 'paused'].includes(run.status)) return;
    const keys = ['steps', 'noProgress', 'progressRetries', 'context', 'output'];
    const limits = settings({ ...run.config, ...Object.fromEntries(keys.filter((key) => Object.hasOwn(input, key))
      .map((key) => [key, input[key]])) });
    if (keys.every((key) => run.config[key] === limits[key])) return;
    for (const key of ['steps', 'context', 'output']) if (limits[key] !== run.config[key]) {
      for (const task of run.tasks) {
        if (task.status !== 'done' && task.model === 'local') task[key] = limits[key];
      }
    }
    for (const key of keys) run.config[key] = limits[key];
    save(run);
  }

  function increaseBudget(convId, limit) {
    if (active.has(convId)) throw new Error('Приостановите проект перед увеличением бюджета');
    const run = get(convId);
    if (!run?.tasks.length || !['blocked', 'paused'].includes(run.status)) throw new Error('Бюджет можно изменить у остановленного плана');
    const [min, max] = settingsRanges.tokenBudget;
    if (!Number.isInteger(limit) || limit < min || limit > max || limit <= projectBudget(run).limit || limit <= (run.localTokens || 0)) {
      throw new Error('Укажите целое число от 30 000 до 10 000 000, больше текущего лимита и расхода');
    }
    run.config.tokenBudget = limit;
    for (const task of run.tasks) {
      if (task.status !== 'blocked' || task.diagnostic?.code !== 'PROJECT_BUDGET') continue;
      task.status = 'pending';
      task.retryFrom = task.attempts;
    }
    run.status = 'paused';
    save(run);
    return run;
  }

  function retryStage(run, task) {
    task.status = task.verificationPending && task.baseline ? 'paused' : 'pending';
    if (task.status === 'paused') task.recoverable = true;
    task.retryFrom = task.attempts;
    if (task.blocker) run.readinessResolved = true;
    delete task.blocker;
    delete task.preflightBlocked;
  }

  function projectMessage(convId, text, requestId, expectedId) {
    const live = active.get(convId)?.run;
    if (!live && active.has(convId)) throw new Error('План обновляется. Повторите уточнение после проверки.');
    const run = live || get(convId);
    if (textError(text)) throw new Error('Проверьте текст сообщения');
    const kind = projectIntent(run, text);
    if (!kind || kind === 'chat' || run.id !== expectedId) throw new Error('Проверьте текущий проект и сообщение');
    if (requestId != null && (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(requestId))) throw new Error('Некорректный ID сообщения');
    if (requestId && store.hasSubmission(convId, requestId)) return { duplicate: true, run };
    const task = live ? run.tasks.find(item => item.model === 'local' && item.status === 'running') :
      run.tasks.find(item => ['blocked', 'paused'].includes(item.status) && dependenciesDone(run, item));
    if (!live && !task && !run.tasks.some(item => item.status === 'pending') && kind === 'clarify' && !run.tasks.every(item => item.preliminary)) {
      throw new Error('Все этапы уже выполнены. Дополните план в редакторе перед продолжением.');
    }
    if (live && !task) throw new Error('Дождитесь начала выполнения локального этапа');
    const hasUpdate = kind !== 'resume' || !/^(?:продолжи(?:те|ть)?|возобнови|continue|resume)[.!?]*$/iu.test(text.trim());
    const next = { ...run, lastActivityAt: Date.now() };
    if (hasUpdate) next.updates = [...(run.updates || []), { text, taskId: task?.id, at: next.lastActivityAt }];
    if (requestId) next.lastProjectRequest = requestId;
    if (!live && kind === 'resume' && task) {
      const target = { ...task };
      retryStage(next, target);
      next.tasks = run.tasks.map(item => item === task ? target : item);
      next.status = 'paused';
    }
    let receipt;
    if (live) receipt = hasUpdate ? 'Уточнение принято для текущего этапа.' : 'Этап уже выполняется.';
    else if (kind === 'clarify') receipt = 'Уточнение сохранено в плане. Для выполнения напишите «Продолжи».';
    store.saveProjectMessage(next, { role: 'user', content: text, meta: { requestId, projectId: run.id, kind } }, receipt);
    Object.assign(run, next);
    changed(convId);
    return { run, receipt };
  }

  function modify(convId, taskId, action) {
    const current = active.get(convId)?.jobs;
    if (current) {
      if (action !== 'pause' || !current.has(taskId)) throw new Error('Проект выполняется');
      current.get(taskId).controller.abort(Object.assign(new Error('Этап приостановлен'), { code: 'STAGE_PAUSE' }));
      return;
    }
    const run = get(convId);
    if (!run || run.status === 'cancelled') throw new Error('Проект отсутствует или отменён');
    if (action === 'cancel-project') {
      run.status = 'cancelled';
      for (const task of run.tasks) if (task.status !== 'done') task.status = 'cancelled';
    } else {
      const task = run.tasks.find(({ id }) => id === taskId);
      if (!task || !['pause', 'retry'].includes(action) || task.status === 'done') throw new Error('Недоступная операция этапа');
      if (action === 'pause') pause(task, false);
      else {
        if (!['paused', 'blocked'].includes(task.status)) throw new Error('Этап не требует повторного запуска');
        retryStage(run, task);
      }
      run.status = 'paused';
    }
    save(run);
  }

  return { get, current, checkCommand, agentTurn, start, resume, edit, modify, projectMessage, increaseBudget, setIntegrationCommand, setProgressLimits, recheck };
}

module.exports = { criteriaRule, legacyToolStop, specification, checkCoverage, settings, projectBudget, defaults, settingsRanges, relative, validId, chatIntent, requestRoute, projectIntent, shouldPlan, validatePlan, plannerPrompt, createOrchestrator, parseModelJson, planPath };
