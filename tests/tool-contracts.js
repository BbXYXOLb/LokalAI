'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createRegistry } = require('../core/tools/registry');
const { catalog, outcome, manifest } = require('../core/tools/contracts');
const structured = require('../core/ollama-structured-tools');
const { createProjectOrchestration } = require('../main/project-orchestration');
const { createStore } = require('../core/db');
const { settings } = require('../core/orchestrator');
const { createWorkspacePermissions } = require('../core/workspace-permissions');
const { createWorkspace } = require('../main/workspace');

test('вложенные схемы проверяются до подтверждения и исполнения без преобразования данных', async () => {
  const reg = createRegistry({ closed: true }).register({ name: 'sample',
    inputSchema: { type: 'object', required: ['items'], properties: {
      items: { type: 'array', minItems: 1, items: { type: 'object', required: ['n'],
        additionalProperties: false, properties: { n: { type:'integer', minimum: 1 }, option: { enum: ['a','b'] } } } },
      a: { type: 'string' }, b: { type: 'string' },
    }, oneOf: [{ required: ['a'] }, { required: ['b'] }] },
    run: args => args });
  const api = createWorkspace({ emit(){}, getWindow: () => assert.fail('unexpected approval') })
    .turn(1).tools(reg, new AbortController().signal);
  for (const [args, field] of [
    [{ items: [{ n: '1' }], a: '' }, '/items/0/n'],
    [{ items: [{ n: 0 }], a: '' }, '/items/0/n'],
    [{ items: [{ n: 1, option: 'c' }], b: '' }, '/items/0/option'],
    [{ items: [{ n: 1, typo: true }], a: '' }, 'typo'],
    [{ items: [{ n: 1 }], a: '', b: '' }, 'вариант'],
    [{ items: [], a: '' }, '/items'],
  ]) {
    const original = JSON.stringify(args);
    const reply = await api.call('sample', args);
    assert.equal(reply.code, 'INVALID_TOOL_ARGUMENTS');
    assert.ok(reply.error.includes(field), reply.error);
    assert.equal(JSON.stringify(args), original);
    assert.throws(() => structured.parse(JSON.stringify({answer:'',calls:[{name:'sample',arguments:args}]}),
      structured.prepare([],reg.openai()).available), /sample/);
  }
  assert.equal((await reg.call('sample',{items:[{n:2}],a:''})).ok,true);
});

test('адаптер сохраняет весь каталог и отказывает при попытке вызвать запрещённый инструмент', async () => {
  const registry = createRegistry();
  for (let i=0; i<128; i++) registry.register({name:'operation_'+i,description:'x'.repeat(320),run(){}});
  const view = await catalog(registry, async name => name === 'operation_1' ? 'deny' : 'allow');
  const prepared = structured.prepare([],view.schemas);
  assert.equal(prepared.available.length,127);
  assert.equal(prepared.available.at(-1).description.length,320);
  assert.deepEqual(prepared.available.map(t=>t.name),view.names);
  const call = name => structured.parse(JSON.stringify({answer:'',calls:[{name,arguments:{}}]}),prepared.available);
  assert.equal(call(view.names.at(-1)).toolCalls[0].name,view.names.at(-1));
  assert.throws(()=>call('operation_1'));
});

test('отказ, синтаксис, тайм-аут и неуспешный процесс имеют разные результаты', () => {
  for (const [code,phase] of [['ACCESS_DENIED','policy'],['COMMAND_SYNTAX','syntax'],['INVALID_TOOL_ARGUMENTS','validation'],
    ['TOOL_UNAVAILABLE','availability'],['PROCESS_CANCELLED','cancelled']]) {
    assert.equal(outcome({ok:false,code,error:'fixture'}).phase,phase);
  }
  const reply=outcome({ok:true,result:{exit:1,stderr:'fixture'}});
  assert.equal(reply.ok,false);
  assert.equal(reply.code,'COMMAND_FAILED');
  assert.equal(reply.result.stderr,'fixture');
  assert.equal(outcome({ok:true,result:{timeout:true}}).code,'COMMAND_TIMEOUT');
  assert.equal(outcome({ok:true,result:{exit:0}}).phase,'completed');
});

test('планировщик и этапы используют одни права независимо от слов цели, контрольная точка переживает перезапуск', async t => {
  const home=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'la-contract-'));
  const root=path.join(home,'Проект');
  fs.mkdirSync(root);
  const db=path.join(home,'state.sqlite');
  let store=createStore(db);
  t.after(()=>{store.close(); fs.rmSync(home,{recursive:true,force:true});});
  const permissions=createWorkspacePermissions(path.join(home,'rights.json'));
  const id=permissions.add(root);
  permissions.set(id,{read:true,list:true,create:true,edit:true,share:true,terminal:true});
  permissions.setDiagnostics(id,false);
  const convId=store.createConversation();
  permissions.bind(convId,id);
  const tasks=['Изучи источник','Изучи сайт'].map((goal,i)=>({
    id:'s'+i,title:'Этап '+i,goal,model:'local',priority:2,dependencies:i?['s0']:[],
    files:[i+'.txt'],artifacts:[i+'.txt'],criteria:[{type:'changed',path:i+'.txt'}],
  }));
  const captures=[];
  let planner;
  const service=createProjectOrchestration({
    store,workspacePermissions:permissions,providers:()=>({providers:[]}),context:()=>65536,
    tools:(_,r)=>r,toolMode:async name=>name==='web.read'?'deny':'allow',
    model:{async local(messages,opts){
      if (!opts.tools) { planner=messages[0].content; return {content:JSON.stringify({tasks})}; }
      const sent=manifest(opts.tools);
      opts.onCatalog({...sent,adapter:'fixture'});
      if(messages.at(-1).role==='tool')return {content:'Готово'};
      captures.push(sent);
      const file=JSON.parse(messages.find(m=>m.role==='user').content).task.artifacts[0];
      return {toolCalls:[{id:'write',name:'fs.write',arguments:{path:file,content:file}}]};
    }},
  });
  await service.start({convId,workspaceId:id,root,goal:'Подготовь два отчёта',config:settings(),providers:[]});
  const run=await service.resume(convId);
  assert.equal(run.status,'done',JSON.stringify(run.errors));
  assert.equal(captures.length,2);
  assert.deepEqual(captures[0],captures[1]);
  assert.deepEqual(run.plannerCatalog.tools,captures[0].names);
  assert.ok(planner.includes(JSON.stringify(captures[0].names)));
  for(const name of ['data.save','browser.read','web.search','terminal.run']) assert.ok(captures[0].names.includes(name),name);
  for(const name of ['web.read','system.which','browser.eval']) assert.ok(!captures[0].names.includes(name));
  store.close(); store=createStore(db);
  for(const task of store.getOrchestration(convId).tasks){
    assert.equal(task.progressDiagnostics[0].request.wire.hash,task.stageCapabilities.hash);
    assert.equal(fs.readFileSync(path.join(root,task.artifacts[0]),'utf8'),task.artifacts[0]);
  }
});

test('регистрация папки без права terminal не обещает запуск процесса в обычном проекте', async t => {
  const { projectCatalog } = require('../main/project-orchestration');
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'la-policy-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const manager = createWorkspacePermissions(path.join(root,'policy.json'));
  const workspaceId = manager.add(root);
  manager.bind(1,workspaceId);
  const run = { id:'preview', convId:1, workspaceId, config:settings({mode:'project'}) };
  const names = async () => (await projectCatalog(run,manager,{},null,async ()=>'allow',true)).names;
  assert.ok(!(await names()).includes('terminal.run'));
  manager.set(workspaceId,{read:true,list:true,terminal:true});
  assert.ok((await names()).includes('terminal.run'));
  assert.ok(!(await names()).includes('web.search'));
});
