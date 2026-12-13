'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID, createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { safeCommand, dockerExecutable } = require('./safe-terminal');
const { snapshot, limits, checkSize } = require('./isolated-project');
const { runIsolatedTest, dockerEndpoint, inspectAndroidImage } = require('./isolated-test');

const { processJobs } = require('../process-jobs');
const { blocker, blocked } = require('../task-blockers');
const run = promisify(execFile);
const lease = new Map();
const imagePattern = /^sha256:[a-f0-9]{64}$/;
const apkPattern = /^[a-f0-9]{64}$/;
const packageName = /^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+$/;
const executable = (base) => base + (process.platform === 'win32' ? '.exe' : '');
const file = (name) => {
  try { return !!name && path.isAbsolute(name) && fs.statSync(name).isFile(); } catch { return false; }
};

function discover() {
  const win = process.platform === 'win32';
  const sdkPaths = [process.env.ANDROID_SDK_ROOT, process.env.ANDROID_HOME, win && process.env.LOCALAPPDATA ?
    path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk') : path.join(os.homedir(), 'Android', 'Sdk'),
    path.join(os.homedir(), 'Library', 'Android', 'sdk')];
  const sdk = sdkPaths.find((root) => root && file(path.join(root, 'platform-tools', executable('adb'))));
  const studio = [win && process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Android', 'Android Studio', 'bin', 'studio64.exe'),
    '/opt/android-studio/bin/studio', '/Applications/Android Studio.app/Contents/MacOS/studio'].find(file);
  const bundledJava = studio && path.resolve(path.dirname(studio), '../jbr/bin', executable('java'));
  const javaHome = process.env.JAVA_HOME && path.join(process.env.JAVA_HOME, 'bin', executable('java'));
  return { sdk: sdk || null, studio: studio || null, adb: sdk ? path.join(sdk, 'platform-tools', executable('adb')) : null,
    emulator: !!sdk && file(path.join(sdk, 'emulator', executable('emulator'))),
    javaHome: file(javaHome) ? process.env.JAVA_HOME : file(bundledJava) ? path.dirname(path.dirname(bundledJava)) : null,
    java: file(javaHome) || file(bundledJava) || require('./system').which('java').length > 0,
    gradle: require('./system').which('gradle').length > 0,
    docker: !!dockerExecutable(process.platform) };
}

function detect(scope) {
  function contains(relative) {
    try { return file(scope.check(relative, 'read')); } catch { return false; }
  }
  const settings = ['settings.gradle', 'settings.gradle.kts'].find(contains);
  const script = ['app/build.gradle.kts', 'app/build.gradle'].find(contains);
  const manifest = contains('app/src/main/AndroidManifest.xml');
  const source = script ? require('../workspace-permissions').readCheckedFile(scope.check, script, 128 * 1024).toString('utf8') : '';
  return { android: !!settings && !!script && manifest, settings, script, manifest,
    composeHint: /jetpack\.compose|androidx\.compose|org\.jetbrains\.kotlin\.plugin\.compose|compose\s*=?\s*true/.test(source),
    gradleWrapper: contains('gradle/wrapper/gradle-wrapper.properties') };
}

// Stage eligibility is based on workspace facts and configuration, never prompt wording.
function supportsStage(scope, command) {
  if (!scope?.id) return false;
  const policy = scope.androidPolicy?.() || {};
  if (policy.localGradle || policy.physicalInstall || policy.exportApk || policy.emulator || policy.image ||
      localGradleTask(command) || /^lokalai-project\s+sha256:[a-f0-9]{64}\s+android-/.test(command)) return true;
  try { return detect(scope).android; }
  catch { return false; }
}

function cache(root, scope, id) {
  if (!apkPattern.test(id)) throw new Error('Некорректный ID APK');
  return path.join(root, scope.id, id + '.apk');
}

function persist(root, scope, data) {
  const hash = createHash('sha256').update(data).digest('hex');
  const target = cache(root, scope, hash);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try { fs.writeFileSync(target, data, { mode: 0o600, flag: 'wx' }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return hash;
}

function readApk(root, scope, id) {
  const target = cache(root, scope, id);
  const bytes = fs.readFileSync(target);
  if (createHash('sha256').update(bytes).digest('hex') !== id) throw new Error('APK изменён');
  return target;
}

function planBuild(args, scope) {
  const recipe = { apk: 'android-build', unit: 'android-unit', instrumentation: 'android-instrumentation' }[args?.task];
  if (!recipe || !imagePattern.test(args?.image || '') || !Array.isArray(args?.files) ||
      args.files.some((name) => typeof name !== 'string' || name.includes('"'))) return null;
  const cmd = ['lokalai-project', args.image, recipe, ...args.files.map((name) => '"' + name + '"')].join(' ');
  return safeCommand(cmd, '.', scope);
}

const runtimeEnv = () => Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => ['SYSTEMROOT', 'WINDIR'].includes(name.toUpperCase())));

function explainBuild(args, scope) {
  const tool = 'android.gradle';
  if (!imagePattern.test(args?.image || '')) return blocker('image', 'Нужен ID Docker-образа с префиксом sha256:', { tool, component: 'Docker image' });
  if (!dockerExecutable(process.platform)) return blocker('docker', 'Исполняемый файл Docker недоступен', { tool, component: 'Docker' });
  const plan = planBuild(args, scope);
  if (!plan) return blocker('size', 'Недопустимый сценарий Gradle, список файлов или область чтения', { tool, permission: 'read' });
  if (!scope.commandAllowed(plan.key, true)) return blocker('approval', 'Точная команда Gradle и её список файлов ещё не согласованы',
    { tool, permission: 'terminal + точная команда lokalai-project', alternatives: ['android.readiness'] });
  return null;
}

const wrapperName = () => process.platform === 'win32' ? 'gradlew.bat' : 'gradlew';
function localGradleTask(command) {
  return /^lokalai-android-local (apk|unit)(?: (auto|online|offline))?$/.exec(command)?.[1] || null;
}

function localGradleArgs(task, mode) {
  return ['--console=plain', ...(mode === 'offline' ? ['--offline'] : []), task === 'apk' ? 'assembleDebug' : 'testDebugUnitTest'];
}

function localBuildProblem(scope, inspect = discover) {
  const tool = 'android.local_gradle';
  if (!scope?.id || !scope.permissions().includes('terminal') || !scope.permissions().includes('read')) {
    return blocker('approval', 'Локальной сборке нужны разрешения чтения и терминала для этого проекта',
      { tool, permission: 'read + terminal' });
  }
  if (scope.androidPolicy?.().localGradle === false) {
    return blocker('approval', 'Локальный Gradle отключён в разрешениях Android этого проекта',
      { tool, permission: 'localGradle' });
  }
  for (const name of [wrapperName(), 'gradle/wrapper/gradle-wrapper.jar', 'gradle/wrapper/gradle-wrapper.properties']) {
    try {
      const stat = fs.lstatSync(scope.check(name, 'read'), { throwIfNoEntry: false });
      if (stat?.isFile() && stat.nlink === 1) continue;
    } catch { /* The same workspace policy is checked again after approval. */ }
    return blocker('androidLocalWrapper', 'Файл Gradle Wrapper отсутствует, недоступен или является ссылкой: ' + name,
      { tool, component: name });
  }
  const host = inspect();
  if (!host.java || !host.sdk) {
    const component = !host.java ? 'JDK' : 'Android SDK';
    return blocker('androidLocalToolchain', 'Локальная сборка требует установленный ' + component, { tool, component });
  }
  return null;
}

function createAndroidTools({ scope, root, runBuild = runIsolatedTest, probeImage = inspectAndroidImage, jobs = processJobs(), inspectHost = discover }) {
  const prop = { type: 'string' };
  const schema = (properties = {}, required = Object.keys(properties)) => ({ type: 'object', properties, required });
  const result = (name, description, inputSchema, handler, extra = {}) => ({ name: 'android.' + name, description,
    inputSchema, run: handler, ...extra });
  const tools = [result('discover', 'Найти Android Studio, Android SDK, ADB, JDK и Gradle, не запуская их.', schema(), discover)];
  if (!scope?.id) return tools;
  const allowed = () => !!scope.androidPolicy?.().emulator;
  const get = () => {
    if (!allowed() || !lease.has(scope.id)) throw new Error('Сначала разрешите тестовый эмулятор и вызовите android.emulator_start');
    return lease.get(scope.id);
  };
  const docker = async (args, { input, ...opts } = {}) => {
    const binary = dockerExecutable(process.platform);
    if (!binary) throw new Error('Docker для Android недоступен');
    const config = fs.mkdtempSync(path.join(os.tmpdir(), 'lokalai-android-docker-'));
    try {
      return await new Promise((resolve, reject) => {
        const child = execFile(binary, ['--config', config, '--host', dockerEndpoint(), ...args],
          { cwd: config, env: runtimeEnv(), maxBuffer: 2 * 1024 * 1024, timeout: 25000, windowsHide: true, ...opts },
          (error, stdout, stderr) => {
            if (error) reject(new Error('Docker/ADB: ' + String(stderr || error.message).slice(-2000)));
            else resolve({ stdout, stderr });
          });
        child.stdin.on('error', () => {});
        child.stdin.end(input);
      });
    } finally { fs.rmSync(config, { force: true, recursive: true }); }
  };
  const adb = (args, opts) => docker(['exec', '-e', 'HOME=/tmp', get().name,
    '/opt/android-sdk/platform-tools/adb', '-s', 'emulator-5554', ...args], opts);
  function app() {
    const current = get();
    if (!current.package) throw new Error('Сначала установите APK этого проекта');
    return current.package;
  }
  async function install(apk, instrumentation) {
    const current = get();
    const source = readApk(root, scope, apk);
    const remote = '/tmp/' + apk + '.apk';
    const write = "require('node:fs').writeFileSync(process.argv[1], require('node:fs').readFileSync(0))";
    await docker(['exec', '-i', current.name, 'node', '-e', write, remote], { input: fs.readFileSync(source) });
    const badging = await docker(['exec', current.name, '/opt/android-sdk/build-tools/current/aapt', 'dump', 'badging', remote]);
    const name = /^package: name='([^']+)'/m.exec(badging.stdout)?.[1];
    if (!packageName.test(name || '')) throw new Error('Не удалось определить ID пакета APK');
    if (instrumentation && (!current.package || name !== current.package + '.test')) {
      throw new Error('Тестовый APK должен принадлежать установленному приложению');
    }
    await adb(['install', '-r', remote]);
    if (instrumentation) current.testPackage = name;
    else {
      current.package = name;
      delete current.testPackage;
    }
    return { package: name, apk };
  }

  async function hostAdb(args, signal) {
    const discovered = discover();
    if (!discovered.adb) throw new Error('Найдите platform-tools в Android SDK');
    const binary = fs.realpathSync.native(discovered.adb);
    const relative = path.relative(scope.root, binary);
    if (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) throw new Error('ADB из проекта запрещён');
    return run(binary, args, { cwd: path.dirname(binary), env: { ...runtimeEnv(), HOME: os.homedir(), USERPROFILE: os.homedir() }, timeout: 25000,
      windowsHide: true, maxBuffer: 512 * 1024, signal });
  }
  const startCode = `
    const fs = require('node:fs'), {spawn} = require('node:child_process');
    fs.cpSync('/opt/avd', '/tmp/avd', {recursive:true});
    const p = spawn('/opt/android-sdk/emulator/emulator',
      ['-avd', 'lokalai', '-no-window', '-no-audio', '-no-snapshot', '-accel', 'off', '-gpu', 'swiftshader_indirect', '-port','5554'],
      {env:{...process.env,HOME:'/tmp',ANDROID_AVD_HOME:'/tmp/avd',ANDROID_HOME:'/opt/android-sdk'},stdio:'inherit'});
    setTimeout(() => process.exit(124), 30 * 60 * 1000).unref();
    p.on('exit', code => process.exit(code ?? 1));
  `;
  async function readiness(args, signal) {
    const details = explainBuild(args, scope);
    if (details) return { ready: false, blocker: details, limits: limits('android-build') };
    const plan = planBuild(args, scope);
    const { image, files, recipe } = plan.isolatedTest;
    try { checkSize(files, scope, recipe); }
    catch {
      return { ready: false, blocker: blocker('size', 'Файлы отсутствуют, превышают лимиты или являются ссылками',
        { tool: 'android.gradle', permission: 'read' }), limits: limits(recipe) };
    }
    const blocked = await probeImage(plan.executable, image, signal);
    return { ready: !blocked, blocker: blocked, limits: limits(recipe), image, task: args.task };
  }

  const gradleArgs = schema({ image: prop, task: prop, files: { type: 'array', items: prop } });
  tools.push(
    result('readiness', 'Проверить точную изолированную сборку Android. Используй ID из настроек проекта, никогда не SHA дистрибутива Wrapper.',
      gradleArgs, (args, context) => readiness(args, context.signal)),
    result('project', 'Распознать Android-проект с модулем app, Gradle и манифестом.', schema(), () => detect(scope)),
    result('gradle', 'Запустить Gradle без сети: task apk, unit или instrumentation. Только точный согласованный набор image/task/files. SHA дистрибутива Gradle не является ID образа.',
      gradleArgs, async (args, context) => {
        const state = await readiness(args, context.signal);
        if (!state.ready) throw blocked(state.blocker);
        const plan = planBuild(args, scope);
        if (!plan || !scope.commandAllowed(plan.key, true)) throw blocked(blocker('approval', 'Разрешение сборки изменилось', { permission: 'terminal' }));
        const { image, files, recipe } = plan.isolatedTest;
        const reply = await runBuild(plan.executable, image, snapshot(files, scope, recipe), { recipe, signal: context.signal, timeout: 300000 });
        const apks = [];
        if (reply.exit === 0) for (const match of reply.stdout.matchAll(/^LOKALAI_ANDROID_APK:([A-Za-z0-9+/=]+)$/gm)) {
          if (apks.length >= 2 || match[1].length > 32 * 1024 * 1024) throw new Error('Недопустимый артефакт Android');
          const bytes = Buffer.from(match[1], 'base64');
          if (bytes.length < 4 || bytes.readUInt32LE(0) !== 0x04034b50) throw new Error('Gradle не вернул APK');
          apks.push(persist(root, scope, bytes));
        }
        const expected = args.task === 'apk' ? 1 : args.task === 'instrumentation' ? 2 : 0;
        return { ...reply, exit: reply.exit === 0 && apks.length !== expected ? 1 : reply.exit,
          stdout: reply.stdout.replace(/^LOKALAI_ANDROID_APK:.*$/gm, '').slice(-12000), stderr: reply.stderr.slice(-8000),
          apk: apks[0], testApk: apks[1] };
      }),
    result('local_gradle', 'Запустить Gradle Wrapper проекта на этом компьютере после ручного подтверждения. Без изоляции Docker. Задачи apk и unit. Auto пробует кэш, затем сеть при промахе; online использует сеть; offline использует кэш.',
      schema({ task: { type: 'string', enum: ['apk', 'unit'] }, mode: { type: 'string', enum: ['auto', 'online', 'offline'] } }, ['task']), async ({ task, mode = 'auto' }, context) => {
        if (!['apk', 'unit'].includes(task) || !['auto', 'online', 'offline'].includes(mode)) throw new Error('Недопустимая команда Gradle');
        if (context.manualApproved !== true) throw blocked(blocker('approval', 'Локальная сборка требует ручного подтверждения точной команды',
          { tool: 'android.local_gradle', permission: 'ручное подтверждение', alternatives: ['android.gradle'] }));
        scope.check('.', 'terminal');
        const host = inspectHost();
        const problem = localBuildProblem(scope, () => host);
        if (problem) throw blocked(problem);
        const win = process.platform === 'win32';
        const launcher = wrapperName();
        const binary = win ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe') : scope.check(launcher, 'read');
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
          /^(?:PATH|JAVA_HOME|ANDROID_HOME|ANDROID_SDK_ROOT|USERPROFILE|HOME|TEMP|TMP|SYSTEMROOT|WINDIR)$/i.test(key)));
        for (const key of Object.keys(env)) {
          if (/^(?:ANDROID_HOME|ANDROID_SDK_ROOT)$/i.test(key) || (host.javaHome && /^JAVA_HOME$/i.test(key))) delete env[key];
        }
        env.ANDROID_HOME = env.ANDROID_SDK_ROOT = host.sdk;
        if (host.javaHome) env.JAVA_HOME = host.javaHome;
        env.GRADLE_USER_HOME = path.resolve(process.env.GRADLE_USER_HOME || path.join(os.homedir(), '.gradle'));
        const cwd = fs.realpathSync.native(scope.root);
        const key = 'gradle:' + (win ? cwd.toLowerCase() : cwd);
        const attempt = async (network) => {
          const args = localGradleArgs(task, network);
          const argv = win ? ['/d', '/c', '.\\gradlew.bat', ...args] : args;
          let category;
          const fragments = { stdout: '', stderr: '' };
          const reply = await jobs.run(binary, argv, {
            cwd, env, key, convId: context.convId, workspaceId: scope.id, signal: context.signal, onProgress: context.onProcess,
            onOutput(stream, text) {
              const fragment = fragments[stream] + text;
              if (/no cached version|no cached (?:listing|resource)|not available for offline mode/i.test(fragment)) category = 'gradle-offline-cache';
              else if (!category && /could not (?:resolve all|download|get resource)|unknownhostexception/i.test(fragment)) category = 'gradle-dependency-resolution';
              else if (!category && /compilation failed|compilation error|compile\w* FAILED|^e: /im.test(fragment)) category = 'gradle-compilation';
              fragments[stream] = fragment.slice(-512);
            },
          });
          return { ...reply, mode: network, category: reply.exit === 0 ? null : category || reply.reason || 'gradle-build-failed' };
        };
        let reply = await attempt(mode === 'online' ? 'online' : 'offline');
        if (mode === 'auto' && reply.reason === 'nonzero-exit' && reply.category === 'gradle-offline-cache' && !context.signal?.aborted) {
          const previousJobId = reply.jobId;
          reply = { ...await attempt('online'), previousJobId };
        }
        if (reply.reason === 'nonzero-exit' && ['gradle-offline-cache', 'gradle-dependency-resolution'].includes(reply.category)) {
          reply.blocker = blocker('gradleDependencies', 'Gradle не смог получить зависимости', { tool: 'android.local_gradle', component: 'Кэш Gradle / репозитории' });
        }
        return reply;
      }, { manualOnly: true, approvalDetail: (args) => {
        const mode = args?.mode || 'auto';
        const launcher = process.platform === 'win32' ? 'gradlew.bat' : './gradlew';
        const command = (network) => launcher + ' ' + localGradleArgs(args?.task, network).join(' ');
        return 'Рабочая директория: ' + scope.root + '\nКоманда: ' + command(mode === 'online' ? 'online' : 'offline') +
          (mode === 'auto' ? '\nПри отсутствии зависимостей также разрешить одну сетевую попытку: ' + command('online') :
            mode === 'online' ? '\nРазрешить доступ Gradle к сети для этой сборки.' : '\n--offline запрещает загрузку зависимостей Gradle. Wrapper может скачать сам дистрибутив до старта Gradle.') +
          '\nGradle запустит код проекта с правами текущего пользователя.\n\n';
      } }),
    result('emulator_start', 'Запустить изолированный Android Emulator из одобренного образа проекта.', schema(), async () => {
      const policy = scope.androidPolicy?.();
      if (!policy?.emulator || !imagePattern.test(policy.image)) throw new Error('Согласуйте образ эмулятора в карточке проекта');
      if (lease.has(scope.id)) {
        const previous = lease.get(scope.id);
        try {
          if ((await docker(['inspect', '--format', '{{.State.Running}}', previous.name])).stdout.trim() === 'true') {
            return { state: 'started' };
          }
        } catch { /* The disposable container has expired or was removed. */ }
        lease.delete(scope.id);
      }
      for (const [id, entry] of lease) {
        try {
          if ((await docker(['inspect', '--format', '{{.State.Running}}', entry.name])).stdout.trim() === 'true') continue;
        } catch { /* Container expired. */ }
        lease.delete(id);
      }
      if (lease.size >= 2) throw new Error('Сначала завершите другой эмулятор LokalAI');
      const name = 'lokalai-android-' + randomUUID();
      await docker(['run', '--rm', '-d', '--name', name, '--pull=never', '--network=none', '--ipc=private', '--read-only',
        '--cap-drop=ALL', '--security-opt=no-new-privileges', '--log-driver=none', '--pids-limit=256', '--memory=5g', '--memory-swap=5g',
        '--cpus=2', '--user=65534:65534', '--tmpfs', '/tmp:rw,exec,nosuid,nodev,size=3g,mode=1777',
        '--entrypoint=node', policy.image, '--eval', startCode], { timeout: 60000 });
      lease.set(scope.id, { name });
      return { state: 'booting', device: 'emulator-5554' };
    }),
    result('emulator_status', 'Дождаться загрузки изолированного эмулятора.', schema(), async (_, context) => {
      const current = get();
      const deadline = Date.now() + 90000;
      do {
        context.signal?.throwIfAborted();
        try {
          const status = await adb(['shell', 'getprop', 'sys.boot_completed'], { timeout: 5000, signal: context.signal });
          if (status.stdout.trim() === '1') return { ready: true, package: current.package };
        } catch { /* The guest ADB daemon is still starting. */ }
        await delay(2000, undefined, { signal: context.signal });
      } while (Date.now() < deadline);
      return { ready: false };
    }),
    result('emulator_stop', 'Удалить только изолированный эмулятор этого проекта.', schema(), async () => {
      const { name } = get();
      await docker(['rm', '-f', name]);
      lease.delete(scope.id);
      return { stopped: true };
    }),
    result('install', 'Установить APK по ID из android.gradle в изолированный эмулятор.', schema({ apk: prop }), async ({ apk }) => {
      return install(apk, false);
    }),
    result('instrument', 'Установить тестовый APK этого приложения и выполнить AndroidJUnitRunner.', schema({ apk: prop }), async ({ apk }) => {
      const { package: name } = await install(apk, true);
      const response = await adb(['shell', 'am', 'instrument', '-w', name + '/androidx.test.runner.AndroidJUnitRunner'], { timeout: 180000 });
      const output = response.stdout.slice(-16000);
      return { exit: /OK \([1-9]\d* tests?\)/.test(output) && !/FAILURES|INSTRUMENTATION_FAILED/.test(output) ? 0 : 1, output };
    }),
    result('devices', 'Перечислить подключённые физические устройства по ADB без чтения их данных.', schema(), async (_, context) => {
      const output = await hostAdb(['devices'], context.signal);
      return { devices: output.stdout.split(/\r?\n/).flatMap((line) => {
        const match = /^([a-zA-Z0-9._-]{1,80})\s+(device|unauthorized|offline)$/.exec(line);
        return match && !match[1].startsWith('emulator-') ? [{ serial: match[1], status: match[2] }] : [];
      }) };
    }, { manualOnly: true }),
    result('physical_install', 'Установить APK на указанное физическое устройство только после ручного подтверждения.', schema({ apk: prop, serial: prop }),
      async ({ apk, serial }, context) => {
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(serial) || serial.startsWith('emulator-')) throw new Error('Некорректный USB-серийный номер');
        const target = readApk(root, scope, apk);
        await hostAdb(['-s', serial, 'install', target], context.signal);
        return { installed: true, serial, apk };
      }, { manualOnly: true }),
    result('export', 'Скопировать APK в новый файл разрешённой рабочей области.', schema({ apk: prop, path: prop }), ({ apk, path: target }) => {
      if (!/\.apk$/i.test(target)) throw new Error('Укажите путь нового файла APK');
      fs.copyFileSync(readApk(root, scope, apk), scope.check(target, 'create'), fs.constants.COPYFILE_EXCL);
      return { path: target, apk };
    }, { manualOnly: true }),
    result('launch', 'Запустить установленное приложение в изолированном эмуляторе.', schema(), async () => {
      const name = app();
      await adb(['shell', 'monkey', '-p', name, '-c', 'android.intent.category.LAUNCHER', '1']);
      return { package: name };
    }),
    result('logcat', 'Получить ограниченный лог только процесса тестируемого приложения.', schema(), async () => {
      const pid = (await adb(['shell', 'pidof', app()])).stdout.trim().split(/\s+/)[0];
      if (!/^\d+$/.test(pid)) throw new Error('Процесс приложения не запущен');
      return { log: (await adb(['logcat', '-d', '--pid=' + pid, '-t', '200'])).stdout.slice(-16000) };
    }),
    result('ui', 'Получить UI-иерархию из изолированного эмулятора.', schema(), async () => {
      app();
      await adb(['shell', 'uiautomator', 'dump', '/data/local/tmp/lokalai-window.xml']);
      return { xml: (await adb(['exec-out', 'cat', '/data/local/tmp/lokalai-window.xml'])).stdout.slice(0, 30000) };
    }),
    result('tap', 'Нажать координаты в изолированном эмуляторе.', schema({ x: { type: 'number' }, y: { type: 'number' } }), async ({ x, y }) => {
      app();
      if (![x, y].every((n) => Number.isInteger(n) && n >= 0 && n <= 8192)) throw new Error('Недопустимые координаты');
      await adb(['shell', 'input', 'tap', String(x), String(y)]);
      return { tapped: true };
    }),
    result('screenshot', 'Сохранить PNG из изолированного эмулятора.', schema(), async () => {
      app();
      const { stdout } = await adb(['exec-out', 'screencap', '-p'], { encoding: 'buffer' });
      if (!Buffer.isBuffer(stdout) || stdout.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('Эмулятор не вернул PNG');
      const target = path.join(root, scope.id, randomUUID() + '.png');
      fs.writeFileSync(target, stdout, { flag: 'wx', mode: 0o600 });
      return { path: target };
    }),
  );
  const gradle = tools.find(({ name }) => name === 'android.gradle');
  gradle.projectBlocker = (args) => explainBuild(args, scope);
  for (const tool of tools) if (!['android.discover', 'android.project', 'android.readiness'].includes(tool.name)) {
    // Argument-dependent approvals stay in projectPolicy at dispatch.
    if (!['android.gradle', 'android.local_gradle'].includes(tool.name)) {
      tool.availability = () => tool.projectPolicy() ? null : 'device-policy';
    }
    tool.projectPolicy = (args) => {
      if (tool.name === 'android.gradle') {
        const plan = planBuild(args, scope);
        return !!plan && scope.commandAllowed(plan.key, true);
      }
      if (['android.devices', 'android.physical_install'].includes(tool.name)) return scope.androidPolicy?.().physicalInstall === true;
      if (tool.name === 'android.local_gradle') return scope.androidPolicy?.().localGradle !== false &&
        scope.permissions().includes('terminal') && scope.permissions().includes('read');
      if (tool.name === 'android.export') return scope.androidPolicy?.().exportApk === true;
      return allowed();
    };
  }
  return tools;
}

module.exports = { supportsStage, createAndroidTools, discover, detect, planBuild, explainBuild, localGradleTask, localBuildProblem };
