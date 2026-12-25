'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {readSpec,compile}=require('../core/intent');
const {readAdvice,objectResponse}=require('../core/structured-response');
const {validatePlan,settings}=require('../core/orchestrator');
const {repairTargets,applyRepair}=require('../core/plan-response');
const {schemas}=require('../core/tools/dev-requests');
const {validateArgs}=require('../core/tools/contracts');
const structured=require('../core/ollama-structured-tools');

test('списки ТЗ — более 12 строк без потери, одиночные поля, недопустимое сокращение',async()=>{
  const requirements=Array.from({length:25},(_,i)=>'Требование '+i);
  const input={kind:'multi-step',goal:'Перенести данные',requirements,criteria:'Все строки',verification:[{text:'Сверить'}]};
  const spec=readSpec(input,'original',{});
  assert.equal(spec.requirements.join('\n'),requirements.join('\n'));
  assert.deepEqual(spec.criteria,['Все строки']);
  assert.deepEqual(spec.verification,['Сверить']);
  let calls=0;
  await assert.rejects(compile({original:'original',answers:[],context:{},threshold:2,signal:new AbortController().signal,
    generate:()=>({content:JSON.stringify(++calls===1 ? {...input,requirements:requirements.map(s=>s.repeat(25))} :
      {...input,requirements:['Одно требование']})})}),{field:'requirements'});
  assert.equal(calls,2);
});

test('несколько ошибок в разных задачах исправляются адресно и атомарно',()=>{
  const step={id:'a',goal:'Создать отчёт',priority:2,title:'Отчёт',model:'local',dependencies:[],
    files:['data.txt'],artifacts:[{path:'data.txt'}],criteria:[{type:'changed',path:'data.txt'}]};
  const draft={tasks:[{...step,priority:0},{...step,id:'b',artifacts:['../data.txt'],dependencies:['absent']}]};
  const validate=p=>validatePlan(p,settings());
  let error;
  assert.throws(()=>validate(draft),e=>{error=e;return true;});
  const target=repairTargets(draft,error);
  const fields=['tasks[0].priority','tasks[1].artifacts[0]','tasks[1].dependencies[0]'];
  assert.deepEqual(target.batch.map(t=>t.field),fields);
  const patches=fields.map((field,i)=>({field,value:[2,'data.txt','a'][i]}));
  assert.throws(()=>applyRepair(draft,target,{patches:[patches[0],{field:'tasks[1].files',value:['bad']}]}));
  assert.throws(()=>validate(applyRepair(draft,target,{patches:[patches[0]]})),{field:fields[1]});
  assert.equal(draft.tasks[0].priority,0);
  const plan=validate(applyRepair(draft,target,{patches}));
  assert.deepEqual(plan.tasks[1].artifacts,step.files);
  assert.equal(plan.tasks[0].goal,step.goal);
  assert.throws(()=>validate({tasks:[{...step,artifacts:[{path:'../data.txt'}]}]}),{field:'tasks[0].artifacts[0]'});
});

test('проверяются все поля, консультант и JSON-адаптер отвергают неполные данные',()=>{
  assert.throws(()=>readAdvice('{"finding":null,"nextStep":""}'),e=>e.issues.length===2);
  assert.deepEqual(readAdvice('```json\n{"finding":"A","nextStep":"B"}\n```'),{finding:'A',nextStep:'B'});
  assert.equal(objectResponse('текст {"cmd":"pwd"}'),null);
  const name='terminal.run',parameters=schemas[name];
  const issues=validateArgs(parameters,{executable:'node --version',timeout:-1,args:[42]});
  for (const key of ['/executable','/timeout','/args/0']) assert.ok(issues.includes(key),issues);
  assert.ok(validateArgs(parameters,{cmd:'pwd',args:[]}));
  const parse=args=>structured.parse(JSON.stringify({answer:'',calls:[{name,arguments:args}]}),[{name,parameters}]);
  assert.throws(()=>parse('{"cmd":'));
  assert.deepEqual(parse('{"cmd":"pwd"}').toolCalls[0].arguments,{cmd:'pwd'});
});
