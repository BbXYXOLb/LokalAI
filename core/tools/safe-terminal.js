'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { recipes, projectFiles } = require('./isolated-project');
const { programName, trustedExecutable } = require('./system');
const { readCheckedFile } = require('../workspace-permissions');

// The approved subset executes explicit arguments or a bounded literal search.
// The original shell command is never executed on this path.
function commandLimit(command) {
  return /^lokalai-project sha256:[a-f0-9]{64} android-/.test(command) ? 96 * 1024 : 2000;
}

function words(command) {
  if (typeof command !== 'string' || command.length > commandLimit(command) || /[\x00-\x1f&|<>^%!`$;'()]/.test(command)) return null;
  const tokens = command.trim().match(/(?:[^\s"]|"[^"]*")+/g);
  if (!tokens || tokens.join('').replace(/\s/g, '') !== command.replace(/\s/g, '')) return null;
  return tokens.map((token) => token.replace(/"/g, ''));
}

function splitDiagnostics(command) {
  if (typeof command !== 'string' || command.length > commandLimit(command)) return null;
  let quoted = false;
  let from = 0;
  let when = 'always';
  const parts = [];
  for (let i = 0; i < command.length; i++) {
    if (command[i] === '"') quoted = !quoted;
    if (quoted || command[i] !== '&') continue;
    parts.push({ cmd: command.slice(from, i).trim(), when });
    when = command[i + 1] === '&' ? 'success' : 'always';
    if (when === 'success') i++;
    from = i + 1;
  }
  parts.push({ cmd: command.slice(from).trim(), when });
  return !quoted && parts.length <= 8 && parts.every(({ cmd }) => cmd) ? parts : null;
}

function gitReadArgs(args) {
  switch (args.join(' ')) {
    case 'ls-files --cached': return ['ls-files', '--cached'];
    case 'rev-parse HEAD': return ['rev-parse', '--verify', 'HEAD'];
    case 'branch --list': return ['for-each-ref', '--count=100', '--format=%(refname:short)', 'refs/heads'];
    case 'symbolic-ref --short HEAD': return ['symbolic-ref', '--short', 'HEAD'];
    default: return null;
  }
}

function checkGitRefs(scope, dotGit) {
  const dirs = [path.join(dotGit, 'refs')];
  let scanned = 0;
  for (const file of ['HEAD', 'packed-refs', 'commondir']) scope.check(path.join(dotGit, file), 'read');
  if (fs.existsSync(path.join(dotGit, 'commondir'))) throw new Error('Внешний git-dir');
  while (dirs.length) {
    const dir = scope.check(dirs.pop(), 'read');
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (++scanned > 2000) throw new Error('Слишком много ссылок Git');
      const file = scope.check(path.join(dir, entry.name), 'read');
      if (entry.isDirectory()) dirs.push(file);
      else if (!entry.isFile()) throw new Error('Недопустимая ссылка Git');
    }
  }
}

function filesFor(scope, cwd, raw, recursive) {
  const relative = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!relative || relative.split('/').includes('..') || /:/.test(relative.replace(/^[a-z]:\//i, ''))) throw new Error('Неоднозначный путь');
  if (path.isAbsolute(raw) && (recursive || /[*?]/.test(relative))) throw new Error('Абсолютный шаблон');
  if (!recursive && !relative.includes('*') && !relative.includes('?')) {
    const file = scope.check(path.resolve(cwd, relative), 'read');
    if (!fs.statSync(file).isFile()) throw new Error('Требуется файл');
    return [file];
  }
  const dirname = path.posix.dirname(relative);
  const pattern = path.posix.basename(relative);
  if (!/^[\p{L}\p{N}_. *?-]+$/u.test(pattern) || /[*?]/.test(dirname)) throw new Error('Неоднозначный шаблон');
  const match = new RegExp('^' + [...pattern].map((c) => c === '*' ? '.*' : c === '?' ? '.' :
    c.replace(/[.\\^$+(){}[\]|]/g, '\\$&')).join('') + '$', process.platform === 'win32' ? 'iu' : 'u');
  const files = [];
  const dirs = [path.resolve(cwd, dirname)];
  let scanned = 0;
  while (dirs.length) {
    const dir = scope.check(dirs.pop(), 'list');
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (++scanned > 3000) throw new Error('Слишком много путей для безопасного поиска');
      const target = path.join(dir, entry.name);
      if (recursive && entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') dirs.push(target);
      else if (entry.isFile() && match.test(entry.name)) files.push(scope.check(target, 'read'));
      if (files.length > 60) throw new Error('Слишком много файлов для безопасного поиска');
    }
  }
  if (!files.length) throw new Error('Нет подходящих файлов');
  return files;
}

function dockerExecutable(platform) {
  const candidates = platform === 'win32' ?
    [path.join(process.env.ProgramW6432 || 'C:/Program Files', 'Docker/Docker/resources/bin/docker.exe'),
      ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'Programs/DockerDesktop/resources/bin/docker.exe')] : [])] :
    ['/usr/bin/docker', '/usr/local/bin/docker'];
  return candidates.find((candidate) => path.isAbsolute(candidate) && fs.existsSync(candidate));
}

function safeCommand(command, rawCwd, scope, platform = process.platform) {
  if (!scope?.id) return null;
  const parts = splitDiagnostics(command);
  if (!parts) return null;
  if (parts.length > 1) {
    const operations = parts.map((part) => ({ ...part, safe: safeCommand(part.cmd, rawCwd, scope, platform) }));
    if (operations.some(({ safe }) => !safe?.diagnostic)) return null;
    const cwd = operations[0].safe.cwd;
    return { cwd, diagnostic: true, sequence: operations,
      key: createHash('sha256').update(JSON.stringify([cwd, operations.map(({ when, safe }) => [when, safe.key])])).digest('hex') };
  }
  const tokens = words(command);
  if (!tokens?.length) return null;
  const [name, ...args] = tokens;
  try {
    const javaProbe = /^(java|javac)(?:\.exe)?$/i.test(name) && args.length === 1 && ['--version','-version'].includes(args[0]);
    const cwd = scope.check(rawCwd || '.', javaProbe && scope.diagnosticsAllowed?.() ? 'list' : 'terminal');
    if (!fs.statSync(cwd).isDirectory()) return null;
    let executable;
    let argv;
    let git = false;
    let findstr;
    let syntaxFile;
    let isolatedTest;
    let diagnostic = false;
    let probe;
    const verb = name.toLowerCase().replace(/\.exe$/, '');
    const versionProbe = (args.length === 1 && (args[0] === '--version' || (['java','javac'].includes(verb) && args[0] === '-version') ||
      (verb === 'go' && args[0] === 'version') || (verb === 'cl' && args[0] === '/?'))) && trustedExecutable(verb);
    if (['where', 'which'].includes(verb) && args.length === 1) {
      programName(args[0]);
      diagnostic = true;
      probe = { type: 'which', program: args[0] };
    } else if (versionProbe || javaProbe) {
      diagnostic = true;
      probe = { type: 'version', program: verb };
    } else if (platform === 'win32' && /^(?:findstr)(?:\.exe)?$/i.test(name)) {
      const flags = [];
      const paths = [];
      let pattern;
      let literal = false;
      for (const arg of args) {
        if (/^\/[ilns]$/i.test(arg)) flags.push(arg.toLowerCase());
        else if (/^\/c:.+/i.test(arg) && !pattern) {
          pattern = arg.slice(3);
          literal = true;
        }
        else if (!pattern && !arg.startsWith('/')) pattern = arg;
        else if (pattern && !arg.startsWith('/')) paths.push(arg);
        else return null;
      }
      if (!pattern || !paths.length || paths.length > 12) return null;
      if (!literal && !flags.includes('/l') && /[.*\\[\]$]/.test(pattern)) return null;
      const inputs = paths.flatMap((file) => filesFor(scope, cwd, file, flags.includes('/s')));
      // Do not let findstr expand paths or interpret patterns as options/regex.
      if (inputs.length > 60 || inputs.some((file) => /[*?]/.test(path.basename(file)))) return null;
      findstr = { files: inputs, pattern, ignoreCase: flags.includes('/i'), numbers: flags.includes('/n') };
    } else if (platform !== 'win32' && name === 'grep' && args[0] === '-F' && args.length >= 3 && args.length <= 14 && !args[1].startsWith('-')) {
      const inputs = args.slice(2).flatMap((file) => filesFor(scope, cwd, file, false));
      if (inputs.length > 60) return null;
      executable = '/usr/bin/grep';
      argv = ['-F', '--', args[1], ...inputs];
    } else if (/^node(?:\.exe)?$/i.test(name) && args.length === 2 && args[0] === '--check' &&
               /\.[cm]?js$/i.test(args[1]) && !/[*?]/.test(args[1])) {
      [syntaxFile] = filesFor(scope, cwd, args[1], false);
      if (fs.statSync(syntaxFile).size > 1024 * 1024) return null;
      executable = process.versions.electron ? path.join(__dirname, '..', '..', 'runtime', 'node', 'node.exe') : process.execPath;
      if (!fs.existsSync(executable)) return null;
      const extension = path.extname(syntaxFile).toLowerCase();
      const inputType = extension === '.mjs' ? ['--input-type=module'] : extension === '.cjs' ? ['--input-type=commonjs'] : [];
      argv = ['--check', ...inputType, '-'];
    } else if (name === 'lokalai-test' && args.length === 2 && /^sha256:[a-f0-9]{64}$/.test(args[0]) &&
               /(?:\.test\.cjs|(?:^|[\\/])test_[^\\/]+\.py)$/i.test(args[1]) && !/[*?]/.test(args[1])) {
      const [file] = filesFor(scope, cwd, args[1], false);
      if (fs.statSync(file).size > 1024 * 1024) return null;
      executable = dockerExecutable(platform);
      if (!executable) return null;
      isolatedTest = { image: args[0], file, runner: /\.py$/i.test(file) ? 'python' : 'node' };
    } else if (name === 'lokalai-project' && args.length >= 3 && /^sha256:[a-f0-9]{64}$/.test(args[0]) &&
               Object.hasOwn(recipes, args[1])) {
      const inputs = args.slice(2);
      if (args[1].startsWith('android-') && inputs.some((file) => /(?:^|\/)(?:local\.properties|.*\.(?:jks|keystore|p12|pfx))$/i.test(file))) return null;
      const files = projectFiles(inputs, cwd, scope, args[1]);
      executable = dockerExecutable(platform);
      if (!files || !executable) return null;
      isolatedTest = { image: args[0], recipe: args[1], files };
    } else if (verb === 'git' && args.length === 1 && args[0] === 'init') {
      scope.check(cwd, 'git');
      const target = scope.check(path.join(cwd, '.git'), 'create');
      if (fs.lstatSync(target, { throwIfNoEntry: false })) return null;
      executable = platform === 'win32' ? path.join(process.env.ProgramW6432 || process.env.ProgramFiles || 'C:/Program Files', 'Git', 'cmd', 'git.exe') : '/usr/bin/git';
      if (!fs.existsSync(executable)) return null;
      git = true;
      argv = ['init', '--template=', '--', '.'];
    } else if (verb === 'git' && gitReadArgs(args)) {
      scope.check(cwd, 'git');
      scope.check(cwd, 'list');
      // Stop discovery at the selected project and reject worktree redirection/config.
      const dotGit = scope.check(path.join(cwd, '.git'), 'read');
      const info = fs.lstatSync(dotGit);
      if (!info.isDirectory()) return null;
      const gitConfig = scope.check(path.join(dotGit, 'config'), 'read');
      if (fs.statSync(gitConfig).size > 65536 ||
          /^\s*\[\s*(?:include|includeIf|extensions)\b|^\s*(?:worktree|fsmonitor)\s*=/im.test(fs.readFileSync(gitConfig, 'utf8'))) return null;
      if (args[0] === 'ls-files') scope.check(path.join(dotGit, 'index'), 'read');
      else {
        checkGitRefs(scope, dotGit);
        diagnostic = true;
      }
      executable = platform === 'win32' ? path.join(process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd', 'git.exe') : '/usr/bin/git';
      if (!fs.existsSync(executable)) return null;
      git = true;
      argv = ['--no-pager', '--no-optional-locks', '--git-dir=' + dotGit, '--work-tree=' + cwd, '-c', 'core.fsmonitor=false', ...gitReadArgs(args)];
    } else return null;
    const key = createHash('sha256').update(JSON.stringify([cwd, tokens])).digest('hex');
    return { executable, argv, cwd, key, git, findstr, syntaxFile, isolatedTest, diagnostic, probe, exact: !!isolatedTest?.recipe || (git && argv[0] === 'init') };
  } catch {
    return null;
  }
}

function runLiteralSearch(request, scope, limit, signal) {
  const pattern = request.ignoreCase ? request.pattern.toLowerCase() : request.pattern;
  let stdout = '';
  let matched = false;
  let read = 0;
  for (const file of request.files) {
    signal?.throwIfAborted();
    const bytes = readCheckedFile(scope.check, file, Math.min(2 * 1024 * 1024, 8 * 1024 * 1024 - read));
    read += bytes.length;
    const encoding = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le' :
      bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : 'utf-8';
    const lines = new TextDecoder(encoding, { fatal: true }).decode(bytes).split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      if (!(request.ignoreCase ? line.toLowerCase() : line).includes(pattern)) continue;
      matched = true;
      if (stdout.length >= limit) continue;
      stdout += (request.files.length > 1 ? file + ':' : '') + (request.numbers ? index + 1 + ':' : '') + line + '\n';
    }
  }
  return { stdout, exit: matched ? 0 : 1 };
}

module.exports = { safeCommand, runLiteralSearch, dockerExecutable };
