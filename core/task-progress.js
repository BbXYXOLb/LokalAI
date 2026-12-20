'use strict';

function stageState(task) {
  if (task.activity?.kind === 'approval' && ['running','verifying'].includes(task.status)) return 'approval';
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
      id: task.id, discovery: task.discovery === true || task.preliminary === true, title: task.title, description: task.goal, weight: task.weight ?? 1,
      dependencies: task.dependencies, status: stageState(task),
      percent: task.status === 'done' ? 100 : Math.min(99, Math.floor(100 * passed / (criteria.length || 1))),
      startedAt: task.firstStartedAt ?? task.startedAt, completedAt: task.status === 'done' ? task.completedAt : null,
      blocker: task.blocker, error: task.error, activity: run.status === 'running' && ['running', 'verifying'].includes(task.status) ? task.activity : null,
      criteria, retries: Math.max(0, (task.attempts || 0) - 1),
      result: task.status === 'done' ? { files: task.result?.changedFiles?.length ?? task.artifacts.length } : null,
    };
  });
  const execution = stages.filter((stage) => !stage.discovery && stage.status !== 'skipped');
  const weight = execution.reduce((total, stage) => total + stage.weight, 0);
  const completedWeight = execution.reduce((total, stage) => total + stage.weight * stage.percent / 100, 0);
  const finished = execution.filter((stage) => stage.status === 'done').length;
  // During discovery the approved specification is the only known denominator.
  const objectives = stages.length && run.specification?.stages || [];
  const total = objectives.length || execution.length;
  let completed = finished;
  let fraction = weight ? completedWeight / weight : null;
  if (objectives.length) {
    const tasks = run.tasks.filter(task => !task.discovery && !task.preliminary && task.status !== 'skipped');
    const scores = objectives.map((_, index) => {
      const owners = execution.filter((stage, i) => (tasks[i].covers ?? [i + 1]).includes(index + 1));
      return owners.length ? Math.min(...owners.map(stage => stage.percent)) : 0;
    });
    completed = scores.filter(score => score === 100).length;
    fraction = scores.reduce((sum, score) => sum + score, 0) / (100 * total);
  }
  const verified = run.status === 'done' && finished === execution.length && completed === total && weight;
  const percent = verified ? 100 : fraction === null ? null :
    Math.min(stages.some(stage => stage.status !== 'done') ? 98 : 99, Math.floor(100 * fraction));
  const metrics = run.telemetry || {};
  const ended = !['running', 'planning'].includes(run.status);
  return {
    localExecutor: run.localExecutor || run.tasks.find(t=>t.status==='running')?.localExecutor,
    escalationDecisions: run.escalationDecisions?.slice(-10),
    consultations: run.consultations?.slice(-20),
    runtimeRevision: run.runtimeRevision, executor: run.executor, lane: run.lane,
    waiting: (run.status === 'paused' && !!run.waitingForApproval) || stages.some(s => s.status === 'approval') ||
      (!ended && run.activity?.kind === 'approval'),
    id: run.id, convId: run.convId, title: run.goal, status: run.status, percent, stages, completed, total,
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
