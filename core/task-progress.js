'use strict';

function stageState(task) {
  if (task.status === 'pending' && task.attempts) return 'retrying';
  if (task.status === 'running' && task.attempts > 1) return 'retrying';
  if (task.status === 'blocked' && task.diagnostic?.code?.startsWith('APPROVAL')) return 'approval';
  return task.status;
}

function progressSnapshot(run) {
  if (!run) return null;
  const stages = run.tasks.map((task) => {
    const criteria = task.criteria.map((check, index) => ({
      type: check.type, path: check.path,
      confirmed: task.status === 'done' || task.verifiedChecks?.includes(index) === true,
    }));
    const passed = criteria.filter(({ confirmed }) => confirmed).length;
    return {
      id: task.id, discovery: task.discovery === true, title: task.title, description: task.goal, weight: task.weight ?? 1,
      dependencies: task.dependencies, status: stageState(task),
      percent: task.status === 'done' ? 100 : Math.min(99, Math.floor(100 * passed / (criteria.length || 1))),
      startedAt: task.firstStartedAt ?? task.startedAt, completedAt: task.status === 'done' ? task.completedAt : null,
      blocker: task.blocker, error: task.error, activity: run.status === 'running' && ['running', 'verifying'].includes(task.status) ? task.activity : null,
      criteria, retries: Math.max(0, (task.attempts || 0) - 1),
      result: task.status === 'done' ? { files: task.result?.changedFiles?.length ?? task.artifacts.length } : null,
    };
  });
  const execution = stages.filter((stage) => !stage.discovery);
  const weight = execution.reduce((total, stage) => total + stage.weight, 0);
  const completedWeight = execution.reduce((total, stage) => total + stage.weight * stage.percent / 100, 0);
  const completed = stages.filter((stage) => stage.status === 'done').length;
  const percent = run.status === 'done' && completed === stages.length && weight ? 100 :
    weight ? Math.min(stages.some((stage) => stage.status !== 'done') ? 98 : 99, Math.floor(100 * completedWeight / weight)) : null;
  const metrics = run.telemetry || {};
  const ended = !['running', 'planning'].includes(run.status);
  return {
    id: run.id, convId: run.convId, title: run.goal, status: run.status, percent, stages, completed,
    startedAt: run.startedAt, lastActivityAt: run.lastActivityAt,
    elapsedMs: (run.elapsedMs || 0) + (run.activeSince && !ended ? Date.now() - run.activeSince : 0),
    steps: metrics.steps || 0, calls: metrics.calls || 0,
    retries: (metrics.retries || 0) + run.tasks.reduce((total, task) => total + Math.max(0, (task.attempts || 0) - 1), 0) +
      Math.max(0, (run.planningAttempts?.length || 0) - 1),
    activity: ended ? null : run.activity,
    integration: run.integration ? { status: run.integration.status, error: run.integration.error, blocker: run.integration.blocker } : null, errors: (run.errors || []).slice(-20),
    revision: run.progressRevision, readinessResolved: run.readinessResolved,
  };
}

module.exports = { progressSnapshot };
