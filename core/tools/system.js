'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const { jdks } = require('./jdk');
const flags = { java: ['-version'], javac: ['-version'], 'g++': ['--version'], gcc: ['--version'], clang: ['--version'], 'clang++': ['--version'],
  cl: ['/?'], node: ['--version'], python: ['--version'], python3: ['--version'], git: ['--version'],
  cmake: ['--version'], ninja: ['--version'], make: ['--version'], rustc: ['--version'], go: ['version'],
  npm: ['--version'], dotnet: ['--version'] };

function programName(input) {
  if (typeof input !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9.+_-]{0,63}$/.test(input)) {
    throw new Error('Укажите имя программы без пути и параметров');
  }
  return input.toLowerCase().replace(/\.exe$/, '');
}

function pathDirs() {
  const value = Object.entries(process.env).find(([key]) => key.toLowerCase() === 'path')?.[1] || '';
  return [...new Set(value.split(path.delimiter).map((p) => p.replace(/^"|"$/g, '')).filter((p) => path.isAbsolute(p) && (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(p))))].slice(0, 100);
}

function which(input) {
  programName(input);
  const names = process.platform === 'win32' && !/\.(?:exe|com|bat|cmd)$/i.test(input)
    ? [input + '.exe', input + '.com', input + '.cmd', input + '.bat'] : [input];
  const matches = [];
  for (const dir of pathDirs()) for (const name of names) {
    const file = path.join(dir, name);
    // Inspect PATH entries only. Never invoke a program found there.
    try {
      if ((process.platform === 'win32' ? fs.lstatSync(file) : fs.statSync(file)).isFile()) {
        if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
        matches.push(file);
      }
    } catch { /* Missing or inaccessible. */ }
    if (matches.length >= 10) return matches;
  }
  const name = programName(input);
  if (['java', 'javac'].includes(name)) return [...new Set([...jdks().map(jdk => jdk[name]), ...matches])].slice(0, 10);
  return matches;
}

function trustedExecutable(name) {
  if (['java', 'javac'].includes(name)) {
    const jdk = jdks()[0];
    return jdk?.trusted ? jdk[name] : null;
  }
  if (!Object.hasOwn(flags, name)) return null;
  const windows = process.platform === 'win32';
  const base = process.env.ProgramW6432 || process.env.ProgramFiles || 'C:/Program Files';
  const dirs = windows ? ({
    git: ['Git/cmd'], node: ['nodejs'], cmake: ['CMake/bin'], clang: ['LLVM/bin'], 'clang++': ['LLVM/bin'], dotnet: ['dotnet'],
    python: ['Python313', 'Python312', 'Python311'], python3: ['Python313', 'Python312', 'Python311'],
  }[name] || []).map((dir) => path.join(base, dir)) : ['/usr/bin', '/bin'];
  if (windows && name === 'cl') {
    for (const year of ['2022', '2019']) for (const edition of ['BuildTools', 'Community', 'Professional', 'Enterprise']) {
      const msvc = path.join(base, 'Microsoft Visual Studio', year, edition, 'VC', 'Tools', 'MSVC');
      try {
        for (const entry of fs.readdirSync(msvc).filter((value) => /^[\d.]+$/.test(value)).sort().reverse().slice(0, 5)) {
          dirs.push(path.join(msvc, entry, 'bin', 'Hostx64', 'x64'));
        }
      } catch { /* MSVC is optional. */ }
    }
  }
  for (const dir of dirs) {
    try {
      const file = path.join(dir, windows ? (name === 'python3' ? 'python' : name) + '.exe' : name);
      const real = fs.realpathSync.native(file);
      const root = fs.realpathSync.native(windows ? base : '/usr/bin');
      const roots = !windows && name === 'npm' ? [root, '/usr/share/nodejs/npm'] : [root];
      if (roots.some((trusted) => {
        const relative = path.relative(trusted, real);
        return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
      }) && fs.statSync(real).isFile()) return real;
    } catch { /* Candidate not installed. */ }
  }
  return null;
}

function runVersion(input, signal) {
  const name = programName(input);
  const executable = trustedExecutable(name);
  if (!executable && ['java','javac'].includes(name)) {
    const jdk = jdks()[0];
    if (jdk) {
      // A configured JDK can be user-writable. Never execute it for diagnostics.
      try {
        const file = path.join(jdk.home, 'release');
        const stat = fs.lstatSync(file);
        if (stat.isFile() && stat.nlink === 1 && stat.size <= 32768) {
          const version = /^JAVA_VERSION="([0-9a-zA-Z.+_-]{1,60})"/m.exec(fs.readFileSync(file, 'utf8'))?.[1];
          if (version) return Promise.resolve({ available: true, program: name, version: name + ' ' + version, source: 'JDK release' });
        }
      } catch { /* Missing version metadata. */ }
    }
  }
  if (!executable) return Promise.resolve({ available: false, program: name, locations: which(input) });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    ['SYSTEMROOT', 'WINDIR'].includes(key.toUpperCase())));
  return new Promise((resolve, reject) => {
    execFile(executable, flags[name], { env, cwd: path.dirname(executable), signal, windowsHide: true,
      timeout: 5000, maxBuffer: 32768 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') return reject(new Error('Не удалось проверить версию программы'));
      // MSVC prints its version on stderr and may return 2 for /?.
      resolve({ available: !error || name === 'cl', program: name, version: (stdout.trim() || stderr.trim()).split(/\r?\n/)[0].slice(0, 300) });
    });
  });
}

function environment(_, { scope } = {}) {
  const { sdk, studio, adb, gradle } = require('./android').discover();
  return {
    ...(scope?.devImage?.() ? { execution: { platform: 'linux', isolation: 'Docker', network: scope.devOnline() ? 'registries' : 'offline',
      tools: ['Java 21','javac','Gradle 8.10.2','Node 22','npm','Python 3.12','pip','git','gcc','make'],
      instructions: 'Поля jdks и platform описывают хост. В контейнере используй команды по имени. Объединяй установку и запуск через &&.' } } : {}),
    jdks: jdks().slice(0, 5), androidSdk: sdk, studio, adb,
    gradle: gradle || !!(process.env.GRADLE_HOME && path.isAbsolute(process.env.GRADLE_HOME) &&
      fs.existsSync(path.join(process.env.GRADLE_HOME, 'bin', process.platform === 'win32' ? 'gradle.bat' : 'gradle'))),
    platform: process.platform, architecture: process.arch, osRelease: os.release(),
    runtime: process.versions.node, pathDirectories: pathDirs().length,
    wsl: process.platform === 'linux' && /microsoft/i.test(os.release()),
    compilers: Object.fromEntries(['g++', 'cl', 'gcc', 'clang'].map((name) => [name, which(name).length > 0])),
  };
}

function createSystemTools() {
  const inputSchema = { type: 'object', properties: { program: { type: 'string' } }, required: ['program'] };
  return [
    { name: 'system.which', description: 'Найти программу по имени в PATH без shell и запуска программы.',
      inputSchema, parallel: true, run: ({ program }) => ({ program, locations: which(program) }) },
    { name: 'system.version', description: 'Проверить версию инструмента из доверенного системного каталога. Параметры фиксированы.',
      inputSchema, parallel: true, run: ({ program }, { signal } = {}) => runVersion(program, signal) },
    { name: 'system.environment', description: 'Диагностика ОС, архитектуры, Node.js и установленных JDK, Android SDK, Gradle и компиляторов. Для поиска Java используй этот инструмент вместо fs.list в Program Files.',
      inputSchema: { type: 'object', properties: {} }, parallel: true, run: environment },
  ];
}

module.exports = { createSystemTools, environment, programName, runVersion, trustedExecutable, which };
