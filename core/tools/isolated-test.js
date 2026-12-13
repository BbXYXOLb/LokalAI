'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { bootstrap } = require('./isolated-project');
const { randomUUID } = require('node:crypto');

function dockerEndpoint(platform = process.platform) {
  return platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
}

function containerArgs(name, image, runner = 'node', recipe) {
  const development = runner === 'development';
  const command = development ? ['--entrypoint=node', image, '--eval', '(' + require('./dev-worker').worker.toString() + ')()'] : recipe ? ['--entrypoint=node', image, '--eval', bootstrap(recipe)] : runner === 'python' ? ['--entrypoint=python', image, '-I', '-B', '-'] :
    ['--entrypoint=node', image, '--input-type=commonjs', '-'];
  const android = recipe?.startsWith('android-');
  const memory = development ? '6g' : android ? '4g' : '256m';
  const tmp = development ? '4g' : android ? '2g' : '64m';
  return ['container', 'create', '--name', name, '--pull=never', '--interactive',
    '--platform=linux', '--no-healthcheck', '--network=none', '--ipc=private', '--read-only', '--log-driver=none',
    '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=' + (development ? 512 : 64),
    '--memory=' + memory, '--memory-swap=' + memory, '--cpus=' + (android || development ? 2 : 1), '--user=65534:65534',
    '--workdir=/', ...(recipe || development ? ['--tmpfs', '/tmp:rw,exec,nosuid,nodev,size=' + tmp + ',mode=1777'] : []), ...command];
}

async function inspectImage(docker, image, signal) {
  const { blocker } = require('../task-blockers');
  const component = 'Docker Engine';
  if (!docker) return blocker('docker', 'Исполняемый файл Docker недоступен', { component });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lokalai-docker-probe-'));
  const invoke = (args) => new Promise((resolve) => execFile(docker,
    ['--config', dir, '--host', dockerEndpoint(), ...args],
    { cwd: dir, env: Object.fromEntries(Object.entries(process.env)
      .filter(([name]) => ['SYSTEMROOT', 'WINDIR'].includes(name.toUpperCase()))),
      windowsHide: true, signal, timeout: 5000, maxBuffer: 32768 },
    (error, stdout) => resolve(error ? null : stdout.trim())));
  try {
    const engine = await invoke(['info', '--format', '{{.OSType}}']);
    signal?.throwIfAborted();
    if (engine !== 'linux') return blocker('docker', 'Linux Docker Engine не готов', { component });
    const details = await invoke(['image', 'inspect', '--format', '{{.Id}} {{.Os}}', image]);
    signal?.throwIfAborted();
    if (!details) return blocker('missingImage', 'В Docker отсутствует согласованный образ', { component: image });
    if (details !== image + ' linux') return blocker('incompatible', 'Указанный ID не соответствует локальному Linux-образу', { component: image });
    return null;
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

async function inspectAndroidImage(docker, image, signal) {
  const prerequisite = await inspectImage(docker, image, signal);
  if (prerequisite) return prerequisite;
  const source = Buffer.from(`
    const fs = require('node:fs'), path = require('node:path');
    const executable = (name) => {
      try { fs.accessSync(name, fs.constants.X_OK); return fs.statSync(name).isFile(); }
      catch { return false; }
    };
    const gradle = (process.env.PATH || '').split(':').some((dir) => executable(path.join(dir, 'gradle')));
    const java = executable(path.join(process.env.JAVA_HOME || '/opt/jdk', 'bin', 'java'));
    const sdk = fs.existsSync('/opt/android-sdk/platforms') && fs.existsSync('/opt/android-sdk/build-tools');
    console.log(JSON.stringify({ gradle, java, sdk }));
  `);
  const result = await runIsolatedTest(docker, image, source, { signal, timeout: 8000 });
  signal?.throwIfAborted();
  if (result.phase === 'create' || result.timeout) {
    return require('../task-blockers').blocker('docker', result.phase === 'create'
      ? 'Docker не создал контейнер проверки. Проверьте ресурсы Docker Engine.'
      : 'Проверка среды в контейнере не завершилась вовремя.', { component: 'Docker Engine' });
  }
  let capabilities;
  try { capabilities = JSON.parse(result.stdout.trim()); } catch { /* Missing Node or unreadable image. */ }
  const missing = ['gradle', 'java', 'sdk'].filter((key) => capabilities?.[key] !== true);
  if (result.exit !== 0 || missing.length) {
    return require('../task-blockers').blocker('incompatible', 'Образ не прошёл проверку Android-среды', {
      component: result.exit !== 0 ? 'Node.js / запуск образа' : missing.map((key) => ({ gradle: 'Gradle', java: 'JDK', sdk: 'Android SDK' })[key]).join(', '),
    });
  }
  return null;
}

async function runIsolatedTest(docker, image, source, options = {}) {
  const name = 'lokalai-test-' + randomUUID();
  const cfg = await fs.mkdtemp(path.join(os.tmpdir(), 'lokalai-docker-'));
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => ['SYSTEMROOT', 'WINDIR'].includes(name.toUpperCase())));
  const exec = (args, { signal, timeout, input } = {}) => new Promise((resolve) => {
    const child = execFile(docker, ['--config', cfg, '--host', dockerEndpoint(), ...args],
      { cwd: cfg, env, signal, timeout: timeout ?? 10000, maxBuffer: options.recipe?.startsWith('android-') ? 68 * 1024 * 1024 : 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => resolve({
        stdout, stderr: stderr || (error && typeof error.code !== 'number' ? 'Не удалось запустить изолированный тест' : ''),
        exit: error ? (typeof error.code === 'number' ? error.code : null) : 0,
        timeout: !!error?.killed,
      }));
    child.stdin.on('error', () => { /* Child exit reports failed startup. */ });
    child.stdin.end(input);
  });
  const began = Date.now();
  try {
    options.signal?.throwIfAborted();
    // A cold Docker layer copy (notably vfs) is setup, independent of the command deadline.
    const created = await exec(containerArgs(name, image, options.development ? 'development' : options.runner, options.recipe), { signal: options.signal, timeout: 60000 });
    if (created.exit !== 0) return { ...created, phase: 'create',
      stderr: created.stderr || 'Docker не создал контейнер. Команда проекта не запускалась.', ms: Date.now() - began };
    if (options.development) {
      const args = ['--config', cfg, '--host', dockerEndpoint(), 'container', 'start', '--attach', '--interactive', name];
      const deadline = AbortSignal.timeout(options.timeout ?? 3600000);
      const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
      try {
        const result = await require('./dev-transport').attach(docker, args, { env, cwd: cfg, windowsHide: true, signal },
          options.development, options.online, options.onOutput);
        return { ...result, phase: 'run', ms: Date.now() - began };
      } catch (error) {
        if (!deadline.aborted || options.signal?.aborted) throw error;
        return { exit: null, phase: 'run', timeout: true, reason: 'execution-timeout', stdout: '', stderr: 'Истёк timeout команды Docker' };
      }
    }
    const result = await exec(['container', 'start', '--attach', '--interactive', name],
      { ...options, input: source });
    return { ...result, phase: 'run', ms: Date.now() - began };
  } finally {
    try { await exec(['container', 'rm', '--force', '--volumes', name]); }
    finally { await fs.rm(cfg, { recursive: true, force: true }); }
  }
}

module.exports = { runIsolatedTest, containerArgs, dockerEndpoint, inspectImage, inspectAndroidImage };
