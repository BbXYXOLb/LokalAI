'use strict';

const { gradleTask } = require('./tools/gradle');
const { localGradleTask } = require('./tools/android');
const { blocker } = require('./task-blockers');

const execution = ['compile', 'build', 'test', 'launch', 'wrapper'];
const executable = ({ type }) => execution.includes(type);
const checks = task => task.criteria.filter(executable).map(c => c.type);

// A planner can omit a command criterion. Keep explicit obligations from the
// assigned specification stages and the final acceptance criteria as well.
function required(run, task) {
  const spec = run.specification;
  const result = new Set(task ? checks(task) : []);
  if (task?.discovery || task?.preliminary || task && task.model !== 'local') return [...result];
  const local = run.tasks.filter(t => t.model === 'local' && !t.preliminary && !t.discovery);
  const files = (task ? [task] : local).flatMap(t => t.files);
  const sources = files.some(f => /\.(?:java|kt|kts|gradle|cs|cpp|cc|c|rs|go|ts|swift|scala)$/i.test(f));
  const stages = task ? (task.covers || [local.indexOf(task) + 1]).map(n => spec.stages[n - 1]) : [];
  const text = (task ? [task.title, task.goal, ...stages] : [run.goal.split(/\n\nЭтапы/)[0], ...spec.criteria])
    .filter(Boolean).join('\n').replace(/(?:без|не требуется|не нужно|не надо|не запускай|не собирай|without|do not) [^.,;\n]+/giu, '');
  if (sources || /gradle|компиляц|компилиру|собери проект|build the project|run tests|запусти тест/iu.test(text)) {
    if (/скомпилир|компиляц|compile(?:Java|Kotlin)?\b/iu.test(text)) result.add('compile');
    if (/соб(?:ери|рать|ран)\s+(?:проект|приложение|мод|jar)|успешн\S* сборк|выполн\S* сборк|gradle[w]? build|build the project/iu.test(text)) result.add('build');
    if (/запуст\S* тест|тесты пройдены|run tests|gradle[w]? test/iu.test(text)) result.add('test');
    if (/запуст(?:и|ить) (?:приложение|программу|клиент|игру)|проверить запуск|gradle[w]? run\b|run the app/iu.test(text)) result.add('launch');
    if (/gradle wrapper|gradlew\.(?:bat|sh)/i.test(text)) result.add('wrapper');
  }
  if (!task && spec.buildOutputs.some(f => !/\.zip$/i.test(f) || sources || spec.development)) result.add('build');
  return [...result];
}

function commandChecks(cmd) {
  if (/^(npm ci && )?npm run build$/.test(cmd)) return ['build','compile'];
  if (/^((npm ci && )?npm test|python -m (unittest discover|pytest)|node --test)$/.test(cmd)) return ['test'];
  const gradle = gradleTask(cmd);
  if (gradle) return { classes: ['compile'], build: ['compile','build','test'], test: ['compile','test'],
    run: ['compile','launch'], wrapper: ['wrapper'] }[gradle];
  if (localGradleTask(cmd) === 'apk' || /^lokalai-project \S+ (npm-build|cmake-build|android-build) /.test(cmd)) return ['build','compile'];
  if (localGradleTask(cmd) || /^lokalai-(test |project \S+ (?:npm-test|node-test|python-unittest|pytest|android-unit|android-instrumentation) )/.test(cmd)) return ['test'];
  return [];
}

function missingCheck(run, task) {
  const cmd = run.config.testCommand.trim();
  const needed = required(run, task).filter(type => type !== 'wrapper');
  // Legacy test is a configured verifier, including syntax and Android checks.
  const allowed = commandChecks(cmd);
  const missing = needed.filter(type => !allowed.includes(type) && !(type === 'test' && cmd && task && checks(task).includes('test') && !gradleTask(cmd)));
  if (!missing.length) return null;
  return blocker('test', 'Для проверки ' + missing.join(', ') + ' нужна соответствующая команда в настройках проекта. ' +
    (task ? '' : run.specification.buildOutputs.join(', ')), { component: missing.join(', ') });
}
module.exports = { execution, executable, required, missingCheck };
