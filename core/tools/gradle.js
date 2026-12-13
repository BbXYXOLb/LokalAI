'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { processJobs } = require('../process-jobs');
const { blocker, blocked } = require('../task-blockers');

const gradleTask = command => /^lokalai-gradle (classes|build|test|run|wrapper)$/.exec(command)?.[1];
const wrapper = ['gradle/wrapper/gradle-wrapper.jar', 'gradle/wrapper/gradle-wrapper.properties'];
function hasWrapper(scope) {
  return wrapper.every(file => {
    const stat = fs.lstatSync(scope.check(file, 'read'), { throwIfNoEntry: false });
    return stat?.isFile() && stat.nlink === 1 && stat.size > 0;
  });
}

// Never pass model text to a shell. Even a fixed goal runs arbitrary project
// code, so only a one-time native confirmation can start this local process.
function launch(scope, task) {
  if (!scope?.id || !['terminal','read'].every(key => scope.permissions().includes(key))) {
    throw blocked(blocker('approval', 'Для сборки нужны разрешения чтения и терминала', { permission: 'read + terminal' }));
  }
  scope.check('.', 'terminal');
  if (scope.androidPolicy?.().localGradle === false && require('./android').detect(scope).android) {
    throw blocked(blocker('approval', 'Локальная сборка Android запрещена политикой проекта', { permission: 'localGradle' }));
  }
  const java = require('./jdk').jdks()[0]?.java;
  if (!java || !path.isAbsolute(java) || !fs.existsSync(java)) throw blocked(blocker('test', 'Укажите JAVA_HOME установленного JDK'));
  let entry;
  if (task !== 'wrapper' && hasWrapper(scope)) {
    // The Windows Java launcher converts classpath arguments through the
    // system code page. hasWrapper already validated this file under cwd.
    entry = [wrapper[0], 'org.gradle.wrapper.GradleWrapperMain'];
  } else {
    const lib = process.env.GRADLE_HOME && path.join(process.env.GRADLE_HOME, 'lib');
    const jars = lib && path.isAbsolute(lib) && fs.existsSync(lib) ? fs.readdirSync(lib) : [];
    const jar = jars.find(f => /^gradle-gradle-cli-main-[\d.]+\.jar$/.test(f)) || jars.find(f => /^gradle-launcher-[\d.]+\.jar$/.test(f));
    if (!jar) throw blocked(blocker('test', 'Укажите GRADLE_HOME или подготовьте Gradle Wrapper проекта'));
    entry = [path.join(lib, jar), 'org.gradle.launcher.GradleMain'];
  }
  return { java, args: ['-classpath', ...entry, '--console=plain', '--rerun-tasks', task] };
}

function gradleTool(scope, command) {
  const task = gradleTask(command);
  if (!task) throw new Error('Недопустимая команда Gradle');
  const plan = launch(scope, task);
  return {
    name: 'build.gradle', manualOnly: true, projectPolicy: () => true,
    description: 'Проверка Gradle, выбранная пользователем для проекта.',
    inputSchema: { type: 'object', properties: {} },
    approvalDetail: () => 'Папка ' + scope.root + '\n' + command + '\n' + JSON.stringify([plan.java, ...plan.args]) +
      '\nЛокальные скрипты и зависимости получат права пользователя, включая сеть и файлы вне проекта. Запускайте только доверенный код.\n',
    async run(_, context) {
      if (!context.manualApproved || JSON.stringify(launch(scope, task)) !== JSON.stringify(plan)) {
        throw blocked(blocker('approval', 'Подтвердите запуск Gradle в этой папке', { permission: command }));
      }
      return processJobs().run(plan.java, plan.args, { cwd: scope.root, key: 'gradle:' + scope.root,
        workspaceId: scope.id, convId: context.convId, signal: context.signal, onProgress: context.onProcess, preview: 16000 });
    },
  };
}

function completeWrapper(scope) {
  return hasWrapper(scope) && ['gradlew', 'gradlew.bat'].every(file => {
    const stat = fs.lstatSync(scope.check(file, 'read'), { throwIfNoEntry: false });
    return stat?.isFile() && stat.nlink === 1 && stat.size > 0;
  });
}
module.exports = { gradleTask, gradleTool, hasWrapper: completeWrapper };
