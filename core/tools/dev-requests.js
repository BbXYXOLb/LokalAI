'use strict';

const { destination, registries } = require('./dev-transport');
const { validateArgs } = require('./registry');

const options = {
  cwd: { type: 'string', description: 'Папка относительно корня проекта, по умолчанию .' },
  timeout: { type: 'integer', minimum: 1, maximum: 3600000, description: 'Тайм-аут запуска в миллисекундах' },
};
const args = { type: 'array', items: { type: 'string' }, maxItems: 128, description: 'Отдельные аргументы без кавычек shell' };
const executable = { type: 'string', pattern:'^\\S+$', description: 'Имя программы без аргументов' };
const examples = {
  'terminal.run': { executable: 'node', args: ['--version'], cwd: '.', timeout: 30000 },
  'terminal.build': { executable: 'npm', args: ['run', 'build'], timeout: 300000 },
  'terminal.script': { path: 'scripts/check.py', args: ['--verbose'] },
  'terminal.http': { url: 'https://registry.npmjs.org/typescript/latest' },
};
const schema = (properties, required) => ({ type: 'object', additionalProperties: false, properties: { ...properties, ...options }, required });
const schemas = {
  'terminal.run': { ...schema({ executable, args, cmd: { type: 'string', description: 'Вместо executable и args, для цепочек && и |' } }, []),
    oneOf: [{ required: ['executable'] }, { required: ['cmd'] }], not:{required:['cmd','args']} },
  'terminal.build': schema({ executable, args }, ['executable']),
  'terminal.script': schema({ path: { type: 'string' }, args }, ['path']),
  'terminal.http': schema({ url: { type: 'string' } }, ['url']),
};
const descriptions = {
  'terminal.build': 'Сборка или тесты в Docker. npm, make, gradle, ./gradlew, gcc, javac и другие установленные программы. Результат временный.',
  'terminal.script': 'Запусти файл проекта .py, .js, .mjs или .cjs по пути относительно cwd внутри Docker.',
  'terminal.http': 'HTTPS GET публичного ресурса до 1 МиБ через прокси Docker, без перенаправлений и авторизации. Домены ' + [...registries].join(', '),
};

function problem(name, code, error) {
  const recoverable = ['INVALID_TOOL_ARGUMENTS','COMMAND_SYNTAX'].includes(code);
  return { ok:false, code, error, recoverable, ...(recoverable ? { example: examples[name] } : {}) };
}

function request(name, input, scope, blocked) {
  const bad = error => problem(name, 'INVALID_TOOL_ARGUMENTS', error);
  const deny = error => problem(name, 'COMMAND_POLICY', error);
  const spec = schemas[name];
  const error = validateArgs(spec, input);
  if (error || Array.isArray(input)) return bad(error || 'Ожидается объект');
  const extra = Object.keys(input).find(k => !Object.hasOwn(spec.properties, k));
  if (extra) return bad('Неизвестное поле ' + extra.slice(0, 60) + '. Допустимы ' + Object.keys(spec.properties).join(', '));
  const { cmd, executable, args = [], cwd = '.', timeout = 3600000 } = input;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 3600000) return bad('timeout должен быть целым от 1 до 3600000 мс');
  if (args.length > 128 || args.some(v => typeof v !== 'string' || v.includes('\0')) || JSON.stringify(args).length > 32768) {
    return bad('args должен содержать до 128 строк без NUL, суммарно до 32768 символов');
  }
  let command;
  if (name === 'terminal.http') {
    if (!scope.devOnline()) return deny('Загрузка зависимостей выключена для этого проекта.');
    let url;
    try { url = new URL(input.url); } catch { return bad('Нужен абсолютный URL HTTPS'); }
    if (url.protocol !== 'https:' || url.port || url.username || url.password || !destination(url.hostname + ':443')) {
      return deny('Разрешён только HTTPS на порту 443 без учётных данных для доменов из описания инструмента.');
    }
    command = { url: url.href, timeout };
  } else if (name === 'terminal.script') {
    const file = input.path;
    if (!/\.(?:[mc]?js|py)$/i.test(file) || /[\\:\0]/.test(file) || file.startsWith('/') || file.split('/').includes('..')) {
      return bad('path должен быть относительным путём к .py, .js, .cjs или .mjs внутри проекта');
    }
    command = { executable: /\.py$/i.test(file) ? 'python' : 'node', args: ['./' + file, ...args], timeout };
  } else if (cmd !== undefined) {
    if (executable !== undefined || input.args !== undefined || !cmd.trim()) return bad('Укажите либо cmd, либо executable и args');
    command = { cmd, timeout };
  } else {
    if (!executable || /\s/.test(executable)) return bad('Укажите executable отдельно от аргументов args');
    command = { executable, args, timeout };
  }
  if (blocked(command.cmd ?? [command.executable, ...(command.args || [])].join(' '))) return deny('Команда запрещена правилами безопасности проекта');
  if (!scope.devImage()) return problem(name, 'DOCKER_UNAVAILABLE', 'Нет согласованного образа Docker');
  const missing = ['read','list','terminal'].find(p => !scope.permissions().includes(p));
  if (missing) return deny('Отсутствует право проекта ' + missing);
  try {
    const plan = require('./dev-sandbox').plan(command, cwd, scope);
    if (!plan) return problem(name, 'COMMAND_SYNTAX', 'Недопустимый синтаксис cmd. Используйте executable и массив args или только &&, |, 2>&1.');
    return { ok:true, command, plan };
  } catch (e) {
    if (e.code === 'COMMAND_POLICY') return deny(e.message);
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return bad('cwd не существует или не является папкой');
    return deny('Недоступна рабочая папка или операция ' + (e.operation || 'terminal'));
  }
}
module.exports = { request, schemas, examples, descriptions };
