'use strict';

const path = require('node:path');
const { readCheckedFile } = require('../workspace-permissions');

const recipes = Object.freeze({
  'node-test': [['node', '--test']],
  'npm-test': [['npm', 'test']],
  'npm-build': [['npm', 'run', 'build']],
  'python-unittest': [['python', '-B', '-m', 'unittest', 'discover']],
  'pytest': [['python', '-B', '-m', 'pytest', '-p', 'no:cacheprovider']],
  'cmake-build': [['cmake', '-S', '.', '-B', '.lokalai-build'], ['cmake', '--build', '.lokalai-build']],
});

function projectFiles(names, cwd, scope) {
  if (!names.length || names.length > 32 || new Set(names).size !== names.length) return null;
  if (names.some((name) => name.length > 160 || !name.split('/').every((part) =>
    /^[\p{L}\p{N}_][\p{L}\p{N}_. -]*$/u.test(part) && !/[. ]$/.test(part) &&
    !/^(?:node_modules|.*\.pem|.*\.key|.*sqlite)$/i.test(part)))) return null;
  return names.map((name) => ({ name, file: scope.check(path.join(cwd, name), 'read') }));
}

function snapshot(files, scope) {
  let remain = 4 * 1024 * 1024;
  return Buffer.from(JSON.stringify(files.map(({ name, file }) => {
    const bytes = readCheckedFile(scope.check, file, Math.min(1024 * 1024, remain));
    remain -= bytes.length;
    return [name, bytes.toString('base64')];
  })));
}

function bootstrap(recipe) {
  const command = recipes[recipe];
  if (!command) throw new Error('Недопустимый сценарий проверки');
  return `
    const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process');
    const root = '/tmp/project';
    for (const [name, data] of JSON.parse(fs.readFileSync(0, 'utf8'))) {
      const file = path.join(root, name);
      if (!file.startsWith(root + '/')) process.exit(1);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(data, 'base64'), { flag: 'wx' });
    }
    const env = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp', NODE_ENV: 'test',
      CI: 'true', npm_config_offline: 'true', npm_config_update_notifier: 'false' };
    for (const [executable, ...args] of ${JSON.stringify(command)}) {
      const result = cp.spawnSync(executable, args, { cwd: root, stdio: ['ignore', 'inherit', 'inherit'], env });
      if (result.error) console.error(result.error.message);
      if (result.status !== 0) process.exit(result.status ?? 1);
    }
  `;
}

module.exports = { recipes, projectFiles, snapshot, bootstrap };
