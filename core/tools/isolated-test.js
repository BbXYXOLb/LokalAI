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
  const command = recipe ? ['--entrypoint=node', image, '--eval', bootstrap(recipe)] : runner === 'python' ? ['--entrypoint=python', image, '-I', '-B', '-'] :
    ['--entrypoint=node', image, '--input-type=commonjs', '-'];
  const android = recipe?.startsWith('android-');
  const memory = android ? '4g' : '256m';
  const tmp = android ? '2g' : '64m';
  return ['container', 'create', '--name', name, '--pull=never', '--interactive',
    '--platform=linux', '--no-healthcheck', '--network=none', '--ipc=private', '--read-only', '--log-driver=none',
    '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=64',
    '--memory=' + memory, '--memory-swap=' + memory, '--cpus=' + (android ? 2 : 1), '--user=65534:65534',
    '--workdir=/', ...(recipe ? ['--tmpfs', '/tmp:rw,exec,nosuid,nodev,size=' + tmp + ',mode=1777'] : []), ...command];
}

async function runIsolatedTest(docker, image, source, options) {
  const name = 'lokalai-test-' + randomUUID();
  const cfg = await fs.mkdtemp(path.join(os.tmpdir(), 'lokalai-docker-'));
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => ['SYSTEMROOT', 'WINDIR'].includes(name.toUpperCase())));
  const exec = (args, { signal, timeout, input } = {}) => new Promise((resolve) => {
    const child = execFile(docker, ['--config', cfg, '--host', dockerEndpoint(), ...args],
      { cwd: cfg, env, signal, timeout: timeout ?? 10000, maxBuffer: options.recipe?.startsWith('android-') ? 18 * 1024 * 1024 : 1024 * 1024, windowsHide: true },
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
    const created = await exec(containerArgs(name, image, options.runner, options.recipe), { signal: options.signal });
    if (created.exit !== 0) return { ...created, ms: Date.now() - began };
    const result = await exec(['container', 'start', '--attach', '--interactive', name],
      { ...options, input: source });
    return { ...result, ms: Date.now() - began };
  } finally {
    try { await exec(['container', 'rm', '--force', '--volumes', name]); }
    finally { await fs.rm(cfg, { recursive: true, force: true }); }
  }
}

module.exports = { runIsolatedTest, containerArgs, dockerEndpoint };
