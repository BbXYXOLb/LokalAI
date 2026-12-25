'use strict';

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { dockerEndpoint, inspectImage, runIsolatedTest } = require('./isolated-test');
const { dockerExecutable } = require('./safe-terminal');
const { readCheckedFile } = require('../workspace-permissions');
const { blocker, blocked } = require('../task-blockers');

// Docker gets only this Dockerfile on stdin. No project build context, mounts,
// host registry credentials, user Docker context, ports or daemon socket.
const recipe = `FROM gradle:8.10.2-jdk21 AS jvm
FROM python:3.12-bookworm AS python
FROM node:22-bookworm
COPY --from=python /usr/local/ /usr/local/
COPY --from=jvm /opt/java/openjdk /opt/java/openjdk
COPY --from=jvm /opt/gradle /opt/gradle
ENV JAVA_HOME=/opt/java/openjdk PATH=/opt/java/openjdk/bin:/opt/gradle/bin:/usr/local/bin:/usr/bin:/bin
RUN java -version && gradle --version && node -v && npm -v && git --version && python -m pip --version
`;
const problem = reason => ({ ...blocker('docker', reason, { component: 'Linux Docker Engine' }),
  action: 'Проверьте Docker Desktop в режиме Linux и повторно включите «Автономный проект». Команды на компьютере не запускались.' });
async function provision(signal) {
  const docker = dockerExecutable(process.platform);
  if (!docker) throw blocked(problem('Не найден Docker CLI'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lokalai-image-'));
  const invoke = (args, input = '') => new Promise((resolve, reject) => {
    const child = execFile(docker, ['--config', dir, '--host', dockerEndpoint(), ...args], {
      cwd: dir, windowsHide: true, signal, timeout: 1800000, maxBuffer: 8 * 1024 ** 2,
      env: Object.fromEntries(Object.entries(process.env).filter(([k]) => ['SYSTEMROOT','WINDIR'].includes(k.toUpperCase()))),
    }, (err, stdout, stderr) => err ? reject(blocked(problem('Docker не подготовил изоляцию. ' + stderr.slice(-400)))) : resolve(stdout.trim()));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
  try {
    if (await invoke(['info','--format','{{.OSType}}']) !== 'linux') throw blocked(problem('Для изоляции нужен Linux Docker Engine'));
    const image = await invoke(['build','--quiet','-'], recipe);
    if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw blocked(problem('Не получен ID среды разработки'));
    const issue = await inspectImage(docker, image, signal);
    if (issue) throw blocked(problem(issue.reason));
    return image;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const wrapper = ['gradlew','gradlew.bat','gradle/wrapper/gradle-wrapper.jar','gradle/wrapper/gradle-wrapper.properties'];
const excluded = /^(?:\.|node_modules$|build$|dist$|target$|out$|venv$|local\.properties$|gradle\.properties\.local$|.*(?:secret|credential|password|token|keystore)|.*\.(?:pem|key|pfx|p12|jks|db|sqlite|kdbx|env|der)$)/i;
function sources(scope) {
  const files = [];
  let size = 0, count = 0;
  function walk(dir, depth) {
    if (depth > 32) throw new Error('Вложенность снимка превышает 32 уровня');
    const entries = fs.opendirSync(scope.check(dir || '.', 'list'));
    try {
      for (let item; (item = entries.readSync());) {
        if (++count > 10000) throw new Error('Снимок проекта превышает 10 000 элементов');
        if (excluded.test(item.name) || /[\\:\x00-\x1f]/.test(item.name)) continue;
        const file = dir ? dir + '/' + item.name : item.name;
        if (item.isDirectory()) walk(file, depth + 1);
        else if (item.isFile()) {
          const content = readCheckedFile(scope.check, file, Math.min(16 * 1024 ** 2, 48 * 1024 ** 2 - size));
          size += content.length;
          if (/-----BEGIN [^\n]*PRIVATE KEY-----|(?:password|api[_-]?key|token|secret)\s*[:=]\s*["']?[^\s]{5}/i.test(content.toString('utf8'))) {
            throw new Error('Файл с возможным секретом запрещён в снимке. Исключите его из проекта.');
          }
          files.push([file, content.toString('base64')]);
        }
      }
    } finally { entries.closeSync(); }
  }
  walk('', 0);
  return files;
}
function description(scope) {
  return 'Одноразовый Linux Docker, без папок хоста. Java 21, Gradle 8.10.2, Python, npm, Node, Git, gcc, make. ' +
    'Выбери один вариант: executable и массив args либо строка cmd без args для цепочки. cwd относительно проекта. Поддерживаются кавычки, &&, |, 2>&1. Пример: pwd && ls -la && java -version 2>&1 | head -3 && gradle --version. ' +
    'Используй команды напрямую без bash -c, CMD, перенаправления в файлы и подстановок. Сохраняй исходники через fs.write/fs.edit. ' +
    'Сеть: ' + (scope.devOnline() ? 'только репозитории пакетов' : 'выключена');
}

// Parse only the container grammar. Never send command text to a shell.
function normalize(argv, strict) {
  const program = argv[0];
  if (program.split('/').includes('..') || !/^(?:pwd|ls|cat|head|tail|wc|sort|uniq|grep|cut|tr|stat|du|which|uname|echo|printf|java|javac|jar|gradle|(?:\.\/)?gradlew(?:\.bat)?|node|npm|npx|python3?|pip3?|pytest|git|make|gcc|g\+\+|cmake|cargo|go|\.\/[\w./-]+)$/.test(program)) {
    if (strict) throw Object.assign(new Error('Программа не разрешена в Docker. Используйте доступные инструменты из описания terminal.run.'), { code: 'COMMAND_POLICY' });
    return false;
  }
  if (/^(?:\.\/)?gradlew(?:\.bat)?$/.test(program)) argv[0] = './gradlew';
  if (argv[0] === 'gradle' && argv[1] === '-version') argv[1] = '--version';
  return true;
}
function commands(cmd, strict = false) {
  if (cmd && typeof cmd === 'object') {
    if (cmd.url) return [[{ argv: ['curl', '-q', '--globoff', '--proto', '=https', '--fail', '--silent', '--show-error',
      '--max-filesize', '1048576', '--max-time', '60', '--url', cmd.url], merge: false }]];
    if (cmd.cmd !== undefined) return commands(cmd.cmd, true);
    const argv = [cmd.executable, ...cmd.args];
    return normalize(argv, true) ? [[{ argv, merge: false }]] : null;
  }
  if (typeof cmd !== 'string' || cmd.length > 2000 || /[\0\r\n]/.test(cmd)) return null;
  const pipelines = [[]];
  let argv = [], merge = false, count = 0;
  const token = /\s+|&&|\||2>&1(?=\s|[|&]|$)|(?:[^\s'"\\;&|<>()$`]+|'[^']*'|"[^"\\$`]*")+/gy;
  function finish() {
    const program = argv[0];
    if (!program || ++count > 16 || !normalize(argv, strict)) return false;
    pipelines.at(-1).push({ argv, merge });
    argv = [];
    merge = false;
    return true;
  }
  while (token.lastIndex < cmd.length) {
    const match = token.exec(cmd);
    if (!match) return null;
    const word = match[0];
    if (/^\s/.test(word)) continue;
    if (word === '|' || word === '&&') {
      if (!finish()) return null;
      if (word === '&&') pipelines.push([]);
    } else if (word === '2>&1') {
      if (!argv.length || merge) return null;
      merge = true;
    } else {
      if (merge) return null;
      argv.push(word.replace(/'([^']*)'|"([^"]*)"/g, (_, single, double) => single ?? double));
    }
  }
  return finish() ? pipelines : null;
}
function plan(cmd, cwd, scope) {
  const list = commands(cmd);
  const image = scope.devImage?.();
  if (!list || !image || !['list','read','terminal'].every(p => scope.permissions().includes(p))) return null;
  const location = scope.check(cwd || '.', 'terminal');
  if (!fs.statSync(location).isDirectory()) throw Object.assign(new Error('cwd'), { code:'ENOTDIR' });
  if (list.flat().some(({ argv }) => argv[0] === 'git')) scope.check(location, 'git');
  return { dev: true, cwd: location, key: createHash('sha256').update(JSON.stringify([scope.id,image,scope.devOnline(),location,cmd.timeout,list])).digest('hex') };
}
async function ready(scope, signal) {
  const image = scope.devImage?.();
  if (!image) return problem('Нет согласованной среды проекта');
  const issue = await inspectImage(dockerExecutable(process.platform), image, signal);
  return issue && problem(issue.reason);
}
async function execute(scope, cmd, cwd, signal, outputs = [], collectJars = false, onOutput) {
  const image = scope.devImage?.();
  const checked = plan(cmd, cwd, scope);
  if (!checked) throw blocked(problem('Недоступно изолированное выполнение команды'));
  const issue = await ready(scope, signal);
  if (issue) throw blocked(issue);
  signal?.throwIfAborted();
  if (scope.devImage() !== image || plan(cmd, cwd, scope)?.key !== checked.key) throw blocked(problem('Права проекта изменились'));
  const payload = { collectJars, files: sources(scope), commands: commands(cmd), cwd: path.relative(scope.root, checked.cwd).split(path.sep).join('/'), outputs };
  const result = await runIsolatedTest(dockerExecutable(process.platform), image, null, {
    development: payload, online: scope.devOnline(), signal, onOutput, timeout: cmd.timeout ?? 3600000,
  }).catch(error => {
    signal?.throwIfAborted();
    throw blocked(problem('Контейнер не запущен или прерван. ' + error.message.slice(0, 300)));
  });
  signal?.throwIfAborted();
  if (result.phase === 'create') throw blocked(problem(result.stderr));
  if (result.exit === 0 && collectJars) outputs = [...result.files.keys()];
  if (result.exit === 0 && outputs.length) {
    if (scope.devImage() !== image) throw blocked(problem('Разрешение среды отозвано'));
    const write = require('./fs').createFsTools({ sandboxRoot: scope.root, check: scope.check }).find(t => t.name === 'fs.write');
    for (const file of outputs) {
      const chunks = result.files.get(file);
      if (!chunks || !/^[\p{L}\p{N}_. +/-]+$/u.test(file) || file.split('/').some(part => !part || part.startsWith('.')) || (!wrapper.includes(file) && !/\.(?:jar|war|class|zip|wasm)$/i.test(file))) {
        throw new Error('Не получен допустимый артефакт сборки ' + file);
      }
      const bytes = Buffer.concat(chunks);
      if (/\.(jar|zip|war)$/i.test(file) && bytes.readUInt32LE(0) !== 0x04034b50) throw new Error('Некорректный архив сборки');
      if (wrapper.includes(file) && fs.existsSync(scope.check(file, 'create'))) throw new Error('Wrapper уже существует');
      write.run({ path: file, content: bytes });
    }
  }
  if (!result.exit) result.artifacts = outputs;
  delete result.files;
  return result;
}
module.exports = { description, provision, wrapper, sources, commands, plan, ready, execute };
