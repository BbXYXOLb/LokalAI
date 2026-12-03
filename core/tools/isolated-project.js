'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { readCheckedFile } = require('../workspace-permissions');

const recipes = Object.freeze({
  'node-test': [['node', '--test']],
  'npm-test': [['npm', 'test']],
  'npm-build': [['npm', 'run', 'build']],
  'python-unittest': [['python', '-B', '-m', 'unittest', 'discover']],
  'pytest': [['python', '-B', '-m', 'pytest', '-p', 'no:cacheprovider']],
  'android-build': [['gradle', '--offline', '--no-daemon', ':app:assembleDebug']],
  'android-unit': [['gradle', '--offline', '--no-daemon', ':app:testDebugUnitTest']],
  'android-instrumentation': [['gradle', '--offline', '--no-daemon', ':app:assembleDebug', ':app:assembleDebugAndroidTest']],
  'cmake-build': [['cmake', '-S', '.', '-B', '.lokalai-build'], ['cmake', '--build', '.lokalai-build']],
});

const limits = (recipe) => recipe?.startsWith('android-') ?
  { count: 512, file: 16 * 1024 * 1024, total: 48 * 1024 * 1024 } :
  { count: 32, file: 1024 * 1024, total: 4 * 1024 * 1024 };

function projectFiles(names, cwd, scope, recipe) {
  if (!names.length || names.length > limits(recipe).count || new Set(names).size !== names.length) return null;
  if (names.some((name) => name.length > 160 || !name.split('/').every((part) =>
    /^[\p{L}\p{N}_][\p{L}\p{N}_. -]*$/u.test(part) && !/[. ]$/.test(part) &&
    !/^(?:node_modules|.*\.pem|.*\.key|.*sqlite)$/i.test(part)))) return null;
  const files = names.map((name) => ({ name, file: scope.check(path.join(cwd, name), 'read') }));
  return files;
}

function checkSize(files, scope, recipe) {
  const max = limits(recipe);
  let total = 0;
  for (const { file } of files) {
    const stat = fs.lstatSync(scope.check(file, 'read'));
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > max.file || (total += stat.size) > max.total) {
      throw new Error('Входные файлы превышают лимиты снимка или содержат ссылку');
    }
  }
}

function snapshot(files, scope, recipe) {
  let remain = limits(recipe).total;
  return Buffer.from(JSON.stringify(files.map(({ name, file }) => {
    const bytes = readCheckedFile(scope.check, file, Math.min(limits(recipe).file, remain));
    remain -= bytes.length;
    return [name, bytes.toString('base64')];
  })));
}

function bootstrap(recipe) {
  const command = recipes[recipe];
  if (!command) throw new Error('Недопустимый сценарий проверки');
  const android = recipe.startsWith('android-');
  const artifacts = recipe === 'android-unit' ? [] : recipe === 'android-build' ?
    ['apk/debug/app-debug.apk'] : recipe === 'android-instrumentation' ?
      ['apk/debug/app-debug.apk', 'apk/androidTest/debug/app-debug-androidTest.apk'] : [];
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
    if (${android}) {
      env.ANDROID_HOME = '/opt/android-sdk';
      env.ANDROID_SDK_ROOT = env.ANDROID_HOME;
      env.JAVA_HOME = process.env.JAVA_HOME || '/opt/jdk';
      env.PATH = (process.env.PATH || env.PATH);
      env.GRADLE_USER_HOME = '/tmp/gradle';
      env.GRADLE_OPTS = '-Xmx1g -Dorg.gradle.workers.max=2';
      if (fs.existsSync('/opt/gradle-cache')) fs.cpSync('/opt/gradle-cache', env.GRADLE_USER_HOME, { recursive: true });
    }
    for (const [executable, ...args] of ${JSON.stringify(command)}) {
      const result = cp.spawnSync(executable, args, { cwd: root, stdio: ['ignore', 'inherit', 'inherit'], env });
      if (result.error) console.error(result.error.message);
      if (result.status !== 0) process.exit(result.status ?? 1);
    }
    if (${recipe === 'android-unit'}) {
      const reports = path.join(root, 'app/build/test-results/testDebugUnitTest');
      let tests = 0;
      if (fs.existsSync(reports)) for (const name of fs.readdirSync(reports)) {
        if (!/^TEST-.*\\.xml$/.test(name)) continue;
        const file = path.join(reports, name);
        if (!fs.lstatSync(file).isFile() || fs.statSync(file).size > 1024 * 1024) process.exit(1);
        const summary = /<testsuite\\b[^>]*>/.exec(fs.readFileSync(file, 'utf8'))?.[0] || '';
        tests += Number(/\\btests="(\\d+)"/.exec(summary)?.[1] || 0);
        if (/\\b(?:errors|failures)="[1-9]\\d*"/.test(summary)) process.exit(1);
      }
      if (!tests) { console.error('Gradle: no unit tests reported'); process.exit(1); }
      console.log('Android unit tests: ' + tests);
    }
    for (const relative of ${JSON.stringify(artifacts)}) {
      const file = path.join(root, 'app/build/outputs', relative);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 24 * 1024 * 1024) process.exit(1);
      console.log('LOKALAI_ANDROID_APK:' + fs.readFileSync(file).toString('base64'));
    }
  `;
}

module.exports = { checkSize, recipes, projectFiles, snapshot, bootstrap, limits };
