'use strict';

// One proposed call per existing agent turn. Never invoke tools here.
const {randomUUID} = require('node:crypto');
const {actionHash} = require('./loop-guard');
const {objectResponse} = require('./structured-response');
const {validateArgs} = require('./tools/contracts');

function modelFailure(round) {
  const fault = round?.request?.argumentFault;
  if (fault && (fault.origin === 'adapter' || !['invalid-object','missing-arguments','parse-rejected'].includes(fault.reason))) return false;
  if (round?.localExhausted && ['generation-budget','argument-part','no-action','reasoning-limit'].includes(round.cause)) return true;
  return !['generation-budget','argument-part','reasoning-limit','length','runtime','permission','unavailable','docker-create','timeout','aborted','model-error'].includes(round?.cause);
}

function nextLevel(run, task, policy, reason) {
  if (!policy?.enabled || !['repair','execute'].includes(policy.mode)) return;
  const previous = run.consultations?.findLast(e=>e.sent && e.task === task.id);
  if (!previous || previous.provider !== policy.provider || previous.revision !== (run.updates?.length || 0)) return;
  const last = task.progressDiagnostics?.at(-1);
  if (!modelFailure(last)) return;
  if (previous.closed) {
    // Successful dispatch alone does not establish that the remedy worked.
    if (previous.level === 'repair' && previous.result?.ok && policy.mode === 'execute' && reason &&
        previous.stateAfter === task.progressEvidence?.length) return 'execute';
    return;
  }
  if (previous.level === 'execute') {
    if (previous.result && !previous.failed) return 'execute';
    return;
  }
  if (previous.level === 'repair') {
    if (policy.mode === 'execute' && (previous.invalid || previous.result && !previous.result.ok)) return 'execute';
    return;
  }
  if (previous.status === 'Передано исполнителю' && !previous.failed && !previous.repair?.executed &&
      (reason || last?.cause && last.cause !== 'progress')) return 'repair';
}

// Never expose delegation, permission changes, user sessions or host administration.
// Only an already offered, explicitly usable workspace operation may be proposed.
async function eligible(schemas, scope, toolMode, target) {
  const allowed = [];
  const permissions = scope.permissions();
  for (const schema of schemas) {
    const name = schema.function.name;
    if (target && name !== target) continue;
    if (!/^(?:fs\.(?:read|list|search|write|edit|mkdir)|terminal\.(?:run|output|http|script|build)|document\.(?:read|create|replace|convert)|data\.(?:read|save|merge|export)|system\.(?:which|version|environment)|web\.(?:search|read))$/.test(name)) continue;
    const required = name.startsWith('terminal.') ? ['terminal'] : name === 'fs.list' ? ['list'] :
      name === 'fs.edit' || name === 'document.replace' ? ['edit'] :
      ['fs.write','fs.mkdir','document.create','document.convert','data.export'].includes(name) ? ['create','edit'] : ['read'];
    if (!required.some(p=>permissions.includes(p))) continue;
    if (await toolMode(name,{scope,unattended:true,autonomousProject:true}) === 'allow') allowed.push(schema);
  }
  return allowed;
}

function proposal(result, offered, task, event) {
  if (result.finishReason !== 'stop' || !result.content) throw new Error('incomplete');
  const obj = objectResponse(result.content);
  if (!obj) throw new Error('object');
  if (obj.return === true && Object.keys(obj).length === 1) return;
  if (Object.keys(obj).length !== 2 || !Object.hasOwn(obj,'arguments')) throw new Error('shape');
  const tool = offered.find(s=>s.function.name===obj.name);
  if (!tool || validateArgs(tool.function.parameters,obj.arguments)) throw new Error('schema');
  const hash = actionHash(obj.name,obj.arguments);
  if (task.actions?.some(a=>a.key===hash && ['completed','pending','unknown'].includes(a.state)) ||
      task.externalAttempts?.includes(hash)) throw new Error('duplicate');
  event.tool = obj.name;
  event.key = hash;
  event.status = 'Ожидает исполнения';
  return {externalTurn:event.provider,content:'',finishReason:'tool_calls',toolCalls:[{id:randomUUID(),name:obj.name,arguments:obj.arguments}]};
}

function receipt(event, info) {
  const ok = !!(info.ok && info.actionId && info.phase === 'completed' && !info.repeated &&
    !info.result?.cached && !info.result?.unchanged && info.result?.ok !== false &&
    (info.result?.exit == null || info.result.exit === 0));
  event.result = {ok, actionId:info.actionId, code:info.code,
    exit:Number.isInteger(info.result?.exit) ? info.result.exit : undefined};
  event.status = ok ? 'Инструмент выполнен' : 'Исполнение не подтверждено';
}
module.exports = {modelFailure,nextLevel,eligible,proposal,receipt};
