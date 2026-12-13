'use strict';

const { blocker } = require('../core/task-blockers');

const labels = { terminal: 'Терминал', git: 'Git', create: 'Создание файлов', edit: 'Редактирование файлов' };

// Ask the existing permission manager to retry just the access check. Never
// replay a tool with side effects, or expand the inherited scope of a child.
async function requestAccess(manager, run, file, operation, reason, signal, confirm) {
  const scope = manager.scope(run.workspaceId);
  const check = () => {
    signal?.throwIfAborted();
    if (manager.chat(run.convId).active !== scope.id || scope.root !== run.root) throw new Error('Привязка проекта изменилась');
    try { scope.check(file, operation); return { ok: true }; }
    catch (error) {
      if (!error.grantable || !Object.hasOwn(labels, error.operation)) throw error;
      return error;
    }
  };
  const result = await scope.run(check, async request => {
    const permission = request.operation;
    if (!confirm || (['terminal','git'].includes(permission) && scope.terminalPolicy() === 'approved-only')) return null;
    const answer = await confirm({
      type: 'warning', title: 'План проекта ожидает разрешения',
      message: labels[permission] + ' · ' + scope.root,
      detail: 'Операция в проекте\n' + reason + '\n\nРазрешение действует для всей этой папки. Для запуска скриптов и непредодобренных команд потребуется отдельное согласование. После согласия этап продолжится автоматически.',
      buttons: ['Отклонить', 'Разрешить на сессию', 'Всегда для проекта'], defaultId: 0, cancelId: 0, noLink: true,
    }, signal);
    check(); // binding, cancellation and directory identity may change while waiting
    if (answer.code) return { code: answer.code, error: 'Окно разрешения недоступно' };
    return [null, 'session', 'always'][answer.response] || { code: 'APPROVAL_DENIED', error: 'Пользователь отклонил запрос' };
  });
  if (result.ok) return null;
  const permission = result.operation || (operation === 'write' ? 'create/edit' : operation);
  return { ...blocker('approval', (result.error || 'Нужно разрешение проекта') + ' · ' + permission + ' · ' + scope.root,
    { permission, component: reason }), ...(result.error ? { code: result.code } : {}) };
}
module.exports = { requestAccess };
