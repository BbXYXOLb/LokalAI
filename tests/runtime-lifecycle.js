'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { createStore } = require('../core/db');
const { validatePlan, createOrchestrator, settings } = require('../core/orchestrator');
const { createProjectOrchestration } = require('../main/project-orchestration');
const { createWorkspacePermissions } = require('../core/workspace-permissions');
const { createAgent } = require('../core/agent');
const { createRegistry } = require('../core/tools/registry');
const { actionJournal } = require('../core/action-journal');
const llm = require('../core/llm');
const fixture = require('./fixtures/plan-141.json');
const fenced = value => '```json\n' + JSON.stringify(value,null,2) + '\n```';

function setup(t) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'runtime-'));
  const root = path.join(home,'Проект');
  fs.mkdirSync(root);
  const permissions = createWorkspacePermissions(path.join(home,'policy.json'));
  const file = path.join(home,'runs.sqlite');
  let store = createStore(file);
  const convId = store.createConversation();
  const workspaceId = permissions.add(root);
  permissions.set(workspaceId,{read:true,list:true,create:true,edit:true,share:true});
  permissions.bind(convId,workspaceId);
  t.after(()=>{ store.close(); fs.rmSync(home,{recursive:true,force:true}); });
  function reopen() {
    store.close();
    store = createStore(file);
    return store;
  }
  return {store,convId,workspaceId,root,permissions,reopen};
}

test('nightly.141 — все восемь этапов, исходная цель и реальная запись до проверки запуска', async t => {
  const {store,convId,workspaceId,root,permissions} = setup(t);
  const raw = fenced(fixture);
  const parsed = validatePlan(raw,settings(),[],'D:/ai_projects');
  assert.equal(parsed.tasks[0].goal.length,838);
  assert.deepEqual(parsed.tasks,fixture.tasks.map(task=>({...task,context:12000,steps:12,output:8192})));
  let plans = 0;
  const engine = createProjectOrchestration({store,workspacePermissions:permissions,context:()=>65536,providers:()=>({}),
    tools:(_,registry)=>registry, model:{ local(messages,opts) {
      if (!opts.tools) { plans++; return {content:raw}; }
      const input = JSON.parse(messages.find(m=>m.role==='user').content);
      const task = input.task;
      assert.equal(task.goal, fixture.tasks.find(r=>r.id===task.id).goal);
      const index = messages.filter(m=>m.role==='tool').length;
      const file = task.artifacts[index];
      if (!file) return {content:'Готово'};
      const text = [...task.criteria,...task.contracts].filter(c=>c.path===file && c.text).map(c=>c.text).join('\n');
      const content = file.endsWith('.js') ? '/* '+text+' */\nvoid 0' : text || 'output';
      return {toolCalls:[{id:'write'+index,name:'fs.write',arguments:{path:file,content}}]};
    }}});
  const goal = 'Цель\nСоздай приложение\n\nЭтапы\n1. проект\n2. интерфейс\n3. данные\n4. тесты\n5. документация';
  const plan = await engine.start({convId,workspaceId,root,goal,config:settings(),providers:[]});
  assert.equal(plan.tasks.length,8,JSON.stringify(plan.errors));
  assert.equal(plans,1);
  const result = await engine.resume(convId);
  assert.equal(result.tasks[0].status,'done',JSON.stringify(result.errors));
  assert.match(fs.readFileSync(path.join(root,'DESIGN.md'),'utf8'), /localStorage/);
  assert.equal(result.status,'blocked');
  assert.match(result.tasks[5].blocker.reason,/launch/);
  assert.equal(result.tasks[7].status,'pending');
});

test('JSON, схема и семантика разделены, обёртки и строковые числа нормализуются без расширения области', () => {
  const one = fixture.tasks[0];
  const validate = overrides=>validatePlan({tasks:[{...one,...overrides}]},settings());
  assert.throws(()=>validatePlan('Ответ\n{"tasks":[',settings()), e=>e.kind==='syntax' && /строка 2/.test(e.message));
  assert.throws(()=>validatePlan('{} {}',settings()), {kind:'syntax'});
  assert.throws(()=>validate({priority:9}),{kind:'schema',field:'tasks[0].priority'});
  assert.throws(()=>validate({dependencies:['missing']}),{kind:'semantic',field:'tasks[0].dependencies[0]'});
  assert.throws(()=>validate({files:['../escape']}),{field:'tasks[0].files[0]'});
  const data = validatePlan('План\n'+fenced([{...one, priority:'1', files:one.files[0]}]),settings());
  assert.deepEqual(data.tasks,validate({}).tasks);
});

test('DeepSeek — исправление одного поля с сохранением прочих этапов и бюджета', async t => {
  const {store,convId,workspaceId,root,permissions} = setup(t);
  let count = 0;
  const engine = createProjectOrchestration({store,workspacePermissions:permissions,context:()=>65536,
    providers:()=>({role:'coordinator',autoDelegate:true,providers:[{id:'deepseek'}],maxProviderRequests:2}),
    model:{external(_,id,prompt) {
      assert.equal(id,'deepseek');
      if (++count === 1) return {content:fenced({tasks:[fixture.tasks[0],{...fixture.tasks[1],priority:12}]}), usage:{total_tokens:111}};
      assert.match(prompt,/tasks\[1\]\.priority/);
      assert.ok(!prompt.includes(fixture.tasks[0].goal));
      return {content:'{"field":"tasks[1].priority","value":2}',usage:{total_tokens:21}};
    }}});
  const plan = await engine.start({convId,workspaceId,root,goal:'Подготовь материалы',config:settings({planner:'deepseek'}),providers:['deepseek']});
  assert.equal(plan.tasks.length,2,JSON.stringify(plan.planningAttempts.map(a=>a.error)));
  assert.equal(plan.tasks[1].priority,2);
  assert.equal(plan.tasks[0].goal,fixture.tasks[0].goal);
  assert.equal(plan.planningAttempts[0].kind,'schema');
  assert.equal(plan.providerTokens,132);
});

test('SQLite — одно продолжение, позднее событие и устаревший снимок не заменяют результат', async t => {
  const {store,convId} = setup(t);
  let count = 0, late;
  const engine = createOrchestrator({store,plan:()=>({tasks:[fixture.tasks[0]]}),baseline:()=>({}),verify:()=>({}),revalidate(){},
    execute(_r,_t,_i,_s,save) { count++; late=save; return {progress:true}; }});
  await engine.start({convId,goal:'Подготовить документ',providers:[],config:settings()});
  const old = store.getOrchestration(convId);
  const started = engine.resume(convId);
  await assert.rejects(engine.resume(convId), /уже выполняется|активен/);
  const done = await started;
  assert.equal(done.status,'done');
  assert.equal(count,1);
  late();
  assert.throws(()=>store.commitRuntime(old),{code:'STALE_RUNTIME'});
  assert.equal(engine.get(convId).runtimeRevision, done.runtimeRevision);
  assert.equal(store.getOrchestration(convId).runtimeRevision, done.runtimeRevision);
  await engine.agentTurn(convId,null,async () => ({resumable:true}));
  const chat = store.getAgentRun(convId);
  assert.equal(chat.status,'paused');
  await engine.agentTurn(convId,null,async run=>{assert.equal(run.id,chat.id);return {ok:true};},true);
  assert.equal(store.getAgentRun(convId).status,'answered');
  assert.equal(store.getOrchestration(convId).id,done.id);
});

test('прерванный эффект не повторяется после открытия БД, изменённые аргументы разрешают исправление', async t => {
  const {store,convId,reopen} = setup(t);
  const run = {convId, id:'chat', lane:'chat', tasks:[],status:'running',activeSince:Date.now(),lastActivityAt:Date.now()};
  const journal = actionJournal({owner:run,save:()=>store.commitRuntime(run)});
  journal.begin('sample.send',{text:'private',id:1});
  assert.doesNotMatch(JSON.stringify(store.getAgentRun(convId)),/private/);
  const reopened = reopen();
  const engine = createOrchestrator({store:reopened});
  assert.equal(engine.current(convId).status,'paused');
  await engine.agentTurn(convId,null,async (owner,save)=>{
    let policy = 'deny';
    const log = actionJournal({owner,save,policy:()=>policy});
    assert.equal(log.begin('sample.send',{id:1,text:'private'}).refusal.code,'EFFECT_UNKNOWN');
    const denied = log.begin('sample.create',{id:2});
    log.finish(denied,{ok:false,code:'TOOL_DENIED',phase:'policy'});
    assert.equal(log.begin('sample.create',{id:2}).refusal.repeated,true);
    const changed = log.begin('sample.create',{id:3});
    assert.ok(changed.entry);
    log.finish(changed,{ok:true,phase:'completed'});
    policy = 'allow';
    assert.ok(log.begin('sample.create',{id:2}).entry);
    return {resumable:true};
  },true);
});

test('OpenAI-compatible HTTP — объект, строковые фрагменты, повреждённая партия и реальная проверка terminal.run', async t => {
  const {permissions,workspaceId,convId,root} = setup(t);
  permissions.set(workspaceId,{read:true,list:true,terminal:true});
  const scope = permissions.scope(workspaceId);
  const registry = require('../core/tools').buildTools({}, {scope});
  const api = require('../main/workspace').createWorkspace({emit(){},getWindow:()=>assert.fail('окно согласования')})
    .turn(convId).tools(registry,new AbortController().signal,scope,true,true,true);
  const requests = [];
  fs.writeFileSync(path.join(root,'probe.js'),'const ok = true;');
  const terminal = {cmd:'node --check probe.js',cwd:'.'};
  scope.rememberCommand(registry.get('terminal.run').safeCommand(terminal).key, 'session');
  const server = createServer(async (req,res)=>{
    const chunks=[];
    for await(const b of req)chunks.push(b);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push(body);
    const call = (index,name,args)=>({index,id:'slot'+index,function:{name,arguments:args}});
    if (!body.stream) {
      res.end(JSON.stringify({choices:[{message:{tool_calls:[call(0,'terminal.run',terminal)]},finish_reason:'tool_calls'}]}));
      return;
    }
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const frame = (delta,finish_reason=null)=>res.write('data: '+JSON.stringify({choices:[{delta,finish_reason}]})+'\n\n');
    frame({reasoning_content:'Проверка среды'});
    if (requests.length===2) frame({tool_calls:[call(0,'terminal.run',terminal),call(1,'fs.write','{"path":')]},'tool_calls');
    else if (requests.length===3) {
      frame({tool_calls:[call(0,'terminal.','{"cmd":"node ')]});
      frame({tool_calls:[{index:0,function:{name:'run',arguments:'--check probe.js","cwd":"."}'}}]},'tool_calls');
    } else if (requests.length===4) frame({content:'Проверено'},'stop');
    else if (requests.length===7) {
      frame({tool_calls:[call(0,'terminal.run','{"comm')]});
      frame({tool_calls:[{index:0,function:{arguments:'and":"PRIVATE"}'}}]},'tool_calls');
    } else if (requests.length===8) frame({content:'Остановлено'},'stop');
    else if (requests.length===9) {
      frame({tool_calls:[call(0,'terminal.run','{"exe')]});
      frame({tool_calls:[{index:0,function:{arguments:'cutable":"node","args":["--version"]}'}}]},'tool_calls');
    }
    else if (requests.length===5) frame({tool_calls:[call(0,'terminal.run',terminal)]},'tool_calls');
    else {
      frame({tool_calls:[call(0,'terminal.run',terminal)]});
      res.write('data: {broken\n\n');
      frame({},'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const cfg = require('../core/config').getConfig().engine;
  const before = {...cfg};
  t.after(()=>{server.close();Object.assign(cfg,before);});
  Object.assign(cfg,{host:'127.0.0.1',port:server.address().port,backend:'llama'});
  const user = [{role:'user',content:'Проверь среду'}];
  assert.deepEqual((await llm.chatComplete(user)).toolCalls[0].arguments,terminal);
  let executed=0;
  const agent = createAgent({llm:{chatComplete:llm.chatStream},generation:{input:65536,output:512,retries:1,repairJson:true},
    tools:{...api,openai:()=>registry.openai().filter(t=>t.function.name==='terminal.run'),
      call(name,args){executed++;return api.call(name,args);}}});
  const result = await agent.run({prompt:user[0].content});
  assert.equal(result.ok,true,JSON.stringify(result.steps).slice(-600));
  assert.equal(executed,1);
  assert.equal(result.retries,1);
  assert.deepEqual(result.steps.find(s=>s.kind==='tool').args,terminal);
  const message = requests[3].messages.at(-1);
  assert.equal(message.tool_call_id,'slot0');
  assert.equal(JSON.parse(message.content).ok,true,message.content);
  assert.deepEqual((await llm.chatStream(user)).toolCalls[0].arguments,terminal);
  assert.equal((await llm.chatStream(user)).finishReason,'incomplete-tool-call');
  const isolated = require('../core/tools').buildTools({}, {scope:{...scope,devImage:()=> 'test'}});
  const validation = require('../main/workspace').createWorkspace({emit(){},getWindow:()=>assert.fail('подтверждение')})
    .turn(convId).tools(isolated,new AbortController().signal,scope,true,true,true);
  const agent2 = createAgent({llm:{chatComplete:llm.chatStream},generation:{input:65536,output:512},
    tools:{...validation,openai:()=>isolated.openai().filter(t=>t.function.name==='terminal.run')}});
  await agent2.run({prompt:user[0].content});
  const receipt = requests[7].messages.find(m=>m.role==='tool').content;
  assert.match(receipt,/executable, cmd.*SSE, фрагментов 2.*command.*без изменений/);
  assert.doesNotMatch(receipt,/PRIVATE/);
  const args = (await llm.chatStream(user)).toolCalls[0].arguments;
  assert.deepEqual(args,{executable:'node',args:['--version']});
  const {argumentIssue} = require('../core/tools/contracts');
  const tool = isolated.get('terminal.run');
  assert.equal(argumentIssue(tool,args),null);
  assert.equal(argumentIssue(tool,{cmd:'pwd'}),null);
  for (const bad of [{},{args:[]},{cmd:'pwd',executable:'node'}]) assert.match(argumentIssue(tool,bad).error,/ровно одно поле/);
  assert.deepEqual(fs.readdirSync(root),['probe.js']);
});

for (const planner of ['local','deepseek']) {
  test('nightly.145 — полный ответ при finish_reason=length, ' + planner, async t => {
    const {store,convId,workspaceId,root,permissions} = setup(t);
    const raw = fenced(fixture);
    const model = () => ({content:raw,finishReason:'length'});
    const engine = createProjectOrchestration({store,workspacePermissions:permissions,context:()=>65536,
      providers:()=>({role:'coordinator',autoDelegate:true,providers:[{id:'deepseek'}],maxProviderRequests:2}),
      model:{local:model,external:model}});
    const run = await engine.start({convId,workspaceId,root,goal:'Этапы\n1. A\n2. B\n3. C\n4. D\n5. E',
      config:settings({planner}),providers:['deepseek']});
    assert.equal(run.tasks.length,8,JSON.stringify(run.planningAttempts.map(a=>[a.source,a.field,a.error])));
    assert.equal(run.planningAttempts.length,1);
    assert.equal(run.planningAttempts[0].source,planner);
    assert.equal(run.planningAttempts[0].finishReason,'length');
    assert.deepEqual(run.tasks.map(t=>t.criteria),fixture.tasks.map(t=>t.criteria));
  });
}

test('nightly.145 — ошибка покрытия содержит индекс, значение и допустимый диапазон в запросе исправления', async t => {
  const {store,convId,workspaceId,root,permissions} = setup(t);
  const prompts = [];
  const engine = createProjectOrchestration({store,workspacePermissions:permissions,context:()=>65536,
    providers:()=>({}),model:{local(messages) {
      prompts.push(messages[0].content);
      return {content:fenced(fixture),finishReason:'stop'};
    }}});
  const run = await engine.start({convId,workspaceId,root,goal:'Этапы\n1. A\n2. B\n3. C\n4. D',
    config:settings(),providers:[]});
  assert.equal(run.tasks.length,0);
  assert.equal(run.planningAttempts[0].field,'tasks[7].covers[0]',run.planningAttempts[0].error);
  assert.equal(run.planningAttempts[0].value,'5');
  assert.match(prompts[1],/tasks\[7\]\.covers\[0\]/);
  assert.match(prompts[1],/1–4/);
  assert.equal(prompts.length,2);
});

test('length не разрешает незакрытый JSON, выход из проекта или потерю обязательного результата', async t => {
  const raw = fenced(fixture);
  for (const [content,goal,field] of [
    [raw.slice(0,-5),'Проверка','JSON'],
    [raw.slice(0,-3),'Проверка','JSON'],
    [raw + '\n{}','Проверка','JSON'],
    [raw.replace('"DESIGN.md"', '"../outside.txt"'),'Проверка','tasks[0].files[0]'],
    [raw,'Артефакты\nrequired.txt','tasks'],
    [raw,'Этапы\n1. A\n2. B\n3. C\n4. D\n5. E\n6. F','tasks'],
  ]) {
    const {store,convId,workspaceId,root,permissions} = setup(t);
    const engine = createProjectOrchestration({store,workspacePermissions:permissions,context:()=>65536,
      providers:()=>({}),model:{local:()=>({content,finishReason:'length'})}});
    const run = await engine.start({convId,workspaceId,root,goal,config:settings({attempts:1}),providers:[]});
    assert.equal(run.tasks.length,0);
    assert.equal(run.planningAttempts[0].field,field);
    assert.deepEqual(fs.readdirSync(root),[]);
  }
});

test('SQLite — точка продолжения и ревизия записаны вместе, устаревшие команды и поздние записи отклоняются', async t => {
  const {store,convId,reopen} = setup(t);
  const engine = createOrchestrator({store});
  let late;
  await engine.agentTurn(convId,null,async (run,save,checkpoint)=>{
    const state = {runtimeId:run.id,history:[{role:'user',content:'продолжить после паузы'}]};
    const stale = structuredClone(run);
    late = () => checkpoint(state);
    checkpoint(state);
    assert.equal(store.getRuntimeCheckpoint(convId).runtimeRevision,engine.current(convId).runtimeRevision);
    assert.throws(()=>store.commitCheckpoint(stale,{...state,history:[]}),{code:'STALE_RUNTIME'});
    assert.throws(()=>checkpoint({...state,runtimeId:'other'}),{code:'STALE_RUNTIME'});
    return {resumable:true};
  });
  assert.throws(late,{code:'STALE_RUNTIME'});
  const db = reopen();
  const next = createOrchestrator({store:db});
  const saved = db.getRuntimeCheckpoint(convId);
  assert.equal(saved.history.length,1);
  await next.agentTurn(convId,null,async run=>{
    assert.equal(run.id,saved.runtimeId);
    return {ok:true};
  },true);
  assert.equal(db.getRuntimeCheckpoint(convId),null);
  const plan = {convId,id:'owner',status:'paused',tasks:[]};
  db.commitRuntime(plan);
  const old = next.get(convId);
  db.commitRuntime(plan);
  await assert.rejects(next.resume(convId,undefined,old),{code:'STALE_RUNTIME'});
  assert.throws(()=>next.checkCommand(convId,{...plan,convId:convId+1}),{code:'STALE_RUNTIME'});
  assert.throws(()=>next.checkCommand(convId,{...old,id:'other'},true),{code:'STALE_RUNTIME'});
  assert.equal(next.checkCommand(convId,old,true).runtimeRevision,plan.runtimeRevision);
});

test('отказ сохраняется без аргументов при рестарте, смена политики возвращает вызов обычной проверке', async t => {
  const {store,convId,reopen} = setup(t);
  const owner = {id:'paused',convId,lane:'chat',tasks:[],status:'paused'};
  let attempts = 0;
  const args = {text:'confidential',path:'x'};
  const deny = () => { attempts++; return {ok:false,code:'TOOL_DENIED',error:'confidential'}; };
  const first = actionJournal({owner,save:()=>store.commitRuntime(owner),policy:()=>'strict'});
  const refusal = await first.invoke('sample.save',args,deny);
  const db = reopen();
  const next = db.getAgentRun(convId);
  assert.doesNotMatch(JSON.stringify(next),/confidential/);
  let rights = 'strict';
  const restored = actionJournal({owner:next,save:()=>db.commitRuntime(next),policy:()=>rights});
  const repeated = await restored.invoke('sample.save',args,deny);
  assert.equal(repeated.actionId,refusal.actionId);
  assert.equal(repeated.source,'permission');
  assert.equal(attempts,1);
  await restored.invoke('sample.save',{...args,path:'y'},deny);
  rights = 'confirm';
  await restored.invoke('sample.save',args,deny);
  assert.equal(attempts,3);
});

test('неизвестный результат не становится успехом и не повторяется в соседнем этапе', async () => {
  let calls = 0;
  const first = {}, second = {};
  const tool = {name:'sample.submit',arguments:{value:1}};
  for (const owner of [first,second]) {
    let n=0;
    const agent = createAgent({
      actions:{owner,save(){},peers:[first,second]},
      llm:{chatComplete:async()=>++n===1 ? {toolCalls:[tool]} : {content:'Готово'}},
      tools:{openai:()=>[],call:()=>{calls++;return {ok:true,result:{status:'uncertain'}};}},
    });
    const answer = await agent.run({prompt:'Передай результат'});
    assert.equal(answer.ok,false);
    assert.equal(answer.reason,'effect-unknown');
    assert.equal(answer.steps.find(s=>s.kind==='tool').actionId,first.actions[0].id);
  }
  assert.equal(first.actions[0].state,'unknown');
  assert.equal(calls,1);
});

test('поздние события планирования, подготовки, проверки и интеграции не создают ревизий',async t=>{
  const {store,convId} = setup(t);
  const callbacks = [];
  const engine = createOrchestrator({store,
    plan(run,signal,save){callbacks.push(save);return {tasks:[fixture.tasks[0]]};},
    prepare(run,task,signal,probes,save){callbacks.push(save);},
    baseline:()=>({}), execute:()=>({progress:true}),
    verify(run,task,reply,signal,save){callbacks.push(save);return {};},
    integrate(run,signal,save){callbacks.push(save);return {};},
  });
  await engine.start({convId,goal:'Проверить документ',providers:[],config:settings()});
  const run = await engine.resume(convId);
  assert.equal(run.status,'done');
  assert.ok(callbacks.length>=4);
  const revision = run.runtimeRevision;
  for (const callback of callbacks) callback();
  assert.equal(engine.get(convId).runtimeRevision,revision);
});

test('проверка этапа и интеграция выполняют реальную команду с квитанциями без повторного запуска после восстановления', async t=>{
  const {store,convId,workspaceId,root,permissions} = setup(t);
  permissions.set(workspaceId,{read:true,list:true,terminal:true,edit:true,create:true});
  const scope = permissions.scope(workspaceId);
  const cmd = 'node --check probe.js';
  const file = 'probe.js';
  const content = 'const ok = true;';
  fs.writeFileSync(path.join(root,file),content);
  const registry = require('../core/tools').buildTools({}, {scope});
  scope.rememberCommand(registry.get('terminal.run').safeCommand({cmd,cwd:root}).key,'session');
  const workspace = require('../main/workspace').createWorkspace({emit(){},getWindow:()=>assert.fail('окно согласования')});
  const calls = [];
  const engine = createProjectOrchestration({store,workspacePermissions:permissions,context:()=>65536,providers:()=>({}),
    tools(id,tools,signal,scope,unattended,observe) {
      const api = workspace.turn(id,observe).tools(tools,signal,scope,true,true,unattended);
      return {...api,call(name,args){calls.push(name);return api.call(name,args);}};
    },
    model:{local(messages,opts) {
      if (!opts.tools) return {content:fenced({tasks:[{id:'check',priority:2,title:'Проверка',goal:'Проверь файл',model:'local',
        files:[file],artifacts:[file],criteria:[{type:'javascript',path:file},{type:'test'}],dependencies:[]}]})};
      return {content:'Готово'};
    }}});
  await engine.start({convId,workspaceId,root,goal:'Проверь файл',providers:[],config:settings({testCommand:cmd})});
  const result = await engine.resume(convId);
  assert.equal(result.status,'done',JSON.stringify([result.errors,result.integration,result.tasks[0].error,calls]));
  const task = result.tasks[0];
  assert.equal(task.result.checks.find(c=>c.type==='test').actionId,task.actions[0].id);
  assert.equal(task.actions[0].state,'completed');
  assert.equal(result.actions[0].state,'completed');
  assert.deepEqual(calls,['terminal.run','terminal.run']);
  await engine.resume(convId);
  assert.equal(calls.length,2);
});

test('сбой между успешным действием и записью истории не вызывает повторную отправку',async t=>{
  const {store,convId,reopen} = setup(t);
  const owner = {id:'chat',convId,lane:'chat',tasks:[],status:'running'};
  const log = actionJournal({owner,checkpointed:true,save:()=>store.commitRuntime(owner)});
  const call = await log.invoke('sample.send',{id:42},()=>({ok:true}));
  assert.throws(()=>log.checkpoint(()=>{throw Error('SQLITE_BUSY');}),/SQLITE_BUSY/);
  const db = reopen();
  const restored = db.getAgentRun(convId);
  const next = actionJournal({owner:restored,checkpointed:true,save:()=>db.commitRuntime(restored)});
  next.checkpoint(()=>db.commitRuntime(restored));
  const reply = await next.invoke('sample.send',{id:42},()=>assert.fail('повторная отправка'));
  assert.equal(reply.code,'EFFECT_UNKNOWN');
  assert.equal(reply.actionId,call.actionId);
  assert.equal(restored.actions.length,1);
});

test('nightly.149 — пустая правка и битый JSON не теряют адрес ошибки при смене планировщика', async t => {
  const {store,convId,workspaceId,root,permissions} = setup(t);
  const a = {id:'a',title:'Материалы',goal:'Сформировать документы',model:'local',priority:2,
    dependencies:[],files:['one.txt','two.txt'],artifacts:['one.txt','two.txt'],criteria:[]};
  const b = {...a,id:'b',dependencies:['a'],files:['end.txt'],artifacts:['end.txt'],
    criteria:[{type:'changed',path:'end.txt'}]};
  const field = 'tasks[0].criteria';
  const prompts = [];
  const replies = [JSON.stringify({field,value:[]}), '{"field":', fenced({field,value:a.files.map(path=>({type:'changed',path}))})];
  const engine = createProjectOrchestration({store,workspacePermissions:permissions,context:()=>65536,
    providers:()=>({role:'coordinator',autoDelegate:true,providers:[{id:'deepseek'}],maxProviderRequests:1}),
    tools:(_,registry)=>registry,
    model:{external:()=>({content:fenced({tasks:[a,b]})}),local(messages,options) {
      if (options.tools) {
        const {task} = JSON.parse(messages.find(message=>message.role==='user').content);
        const index = messages.filter(message=>message.role==='tool').length;
        const path = task.artifacts[index];
        return path ? {toolCalls:[{id:task.id+index,name:'fs.write',arguments:{path,content:'result '+path}}]} : {content:'Готово'};
      }
      prompts.push(messages[0].content);
      return {content:replies.shift(),finishReason:'stop'};
    }}});
  const run = await engine.start({convId,workspaceId,root,goal:'Подготовь материалы',
    config:settings({planner:'deepseek',attempts:3}),providers:['deepseek']});
  assert.equal(run.tasks.length,2,JSON.stringify(run.planningAttempts.map(d=>[d.field,d.error])));
  assert.deepEqual(run.tasks[0].criteria,a.files.map(path=>({type:'changed',path})));
  assert.deepEqual(run.tasks[1].dependencies,['a']);
  assert.deepEqual(run.tasks[1].criteria,b.criteria);
  assert.deepEqual(run.planningAttempts.map(d=>d.source),['deepseek','local','local','local']);
  for (const prompt of prompts) {
    assert.match(prompt,/tasks\[0\]\.criteria/);
    assert.doesNotMatch(prompt,/Разбей исходную цель/);
    assert.match(prompt,/от 1 до 12/);
  }
  assert.match(prompts[1],/без изменений/);
  assert.match(prompts[2],/строка 1/);
  const finished = await engine.resume(convId);
  assert.deepEqual(finished.tasks.map(task=>task.status),['done','done'],JSON.stringify(finished.errors));
  for (const file of [...a.artifacts,...b.artifacts]) assert.equal(fs.readFileSync(path.join(root,file),'utf8'),'result '+file);
});

test('точечная правка пути не меняет соседние критерии, область записи и другие этапы', () => {
  const {repairTarget,applyRepair} = require('../core/plan-response');
  const a = fixture.tasks[0];
  const draft = {tasks:[{...a,criteria:[a.criteria[0],{...a.criteria[1],path:'other.txt'}]},fixture.tasks[1]]};
  const validate = plan=>validatePlan(plan,settings());
  let error;
  assert.throws(()=>validate(draft),e=>{error=e;return e.field==='tasks[0].criteria[1].path';});
  const target = repairTarget(draft,error);
  const field = target.field;
  assert.equal(field,error.field);
  assert.throws(()=>applyRepair(draft,target,{field:'tasks[0].files',value:['other.txt']}),/только/);
  assert.throws(()=>applyRepair(draft,target,{field,value:a.files[0],extra:true}),/только/);
  assert.throws(()=>validate(applyRepair(draft,target,{field,value:'../escape'})), {field});
  assert.equal(repairTarget(draft,{field:'tasks[0].__proto__.x'}),null);
  const criteria = [{type:'launch'},{type:'exists',path:a.files[0]}];
  for (const reply of [{field,value:a.files[0]}, {field:'tasks[0].criteria',value:criteria},
    {tasks:[{...a,criteria,files:['other.txt'],artifacts:[],goal:'другая цель'}]}]) {
    const patched = applyRepair(draft,target,reply);
    const plan = validate(patched);
    assert.deepEqual(plan.tasks[0].criteria,a.criteria.slice(0,2));
    assert.deepEqual(patched.tasks[1],fixture.tasks[1]);
    assert.deepEqual(patched.tasks[0].artifacts,a.artifacts);
    assert.equal(patched.tasks[0].goal,a.goal);
    assert.equal(draft.tasks[0].criteria[1].path,'other.txt');
  }
});

test('недостающие проверки дополняются без удаления артефактов и принятых критериев', async t => {
  const {store,convId,workspaceId,root,permissions} = setup(t);
  const task = {...fixture.tasks[0], criteria:[{type:'launch'}]};
  const field = 'tasks[0].criteria';
  const check = {type:'changed',path:task.files[0]};
  const replies = [{tasks:[task]}, {field,value:[check]}, {field,value:[...task.criteria,check]}];
  const engine = createProjectOrchestration({store,workspacePermissions:permissions,context:()=>65536,
    providers:()=>({}),model:{local:()=>({content:fenced(replies.shift())})}});
  const run = await engine.start({convId,workspaceId,root,goal:'Подготовь материалы',config:settings({attempts:3}),providers:[]});
  assert.equal(run.planningAttempts[0].field,field);
  assert.match(run.planningAttempts[1].error,/Сохрани/);
  assert.deepEqual(run.tasks[0].criteria,[...task.criteria,check]);
  assert.deepEqual(run.tasks[0].artifacts,task.artifacts);
});

test('SSE — чередование вызовов по id, полные и обрезанные аргументы', async t=>{
  const frames=[
    [['empty','fs.read',undefined]],
    [['alpha','fs.read','{"pa'],['beta','fs.list','{"path":'],['alpha',undefined,'th":"имя"}'],['beta',undefined,'"."}']],
    [['c','terminal.run',JSON.stringify('{"cmd":"pwd"}')]],
    [['d','terminal.run','{"cmd":"pwd"}']],
    [['e','fs.write','{"path":"file"}'],['f','fs.read','{"path":']],
  ];
  const server=createServer((req,res)=>{
    req.resume();
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const frame=choice=>res.write('data: '+JSON.stringify({choices:[choice]})+'\n\n');
    for (const [id,name,args] of frames.shift()) frame({delta:{tool_calls:[{id,function:{name,arguments:args}}]}});
    frame({delta:{},finish_reason:frames.length===1?'length':'tool_calls'});
    res.end('data: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const cfg=require('../core/config').getConfig().engine, before={...cfg};
  t.after(()=>{server.close();Object.assign(cfg,before);});
  Object.assign(cfg,{host:'127.0.0.1',port:server.address().port,backend:'llama'});
  const request=()=>llm.chatStream([{role:'user',content:'Проверка'}]);
  const empty = await request();
  assert.equal(empty.toolCalls,null);
  assert.deepEqual(empty.argumentFault,{origin:'SSE',reason:'missing-arguments',fragments:0});
  assert.deepEqual((await request()).toolCalls,[
    {id:'alpha',name:'fs.read',arguments:{path:'имя'}},{id:'beta',name:'fs.list',arguments:{path:'.'}}]);
  assert.deepEqual((await request()).toolCalls[0].arguments,{cmd:'pwd'});
  for(let i=0;i<2;i++) {
    const result=await request();
    assert.equal(result.toolCalls,null);
    assert.equal(result.finishReason,'incomplete-tool-call');
  }
});

test('планировщик исправляет несколько этапов за одну правку, выполняет проверяемую работу',async t=>{
  const {store,convId,workspaceId,root,permissions}=setup(t);
  const a={id:'a',goal:'Запиши текст',priority:0,title:'Ввод',model:'local',dependencies:[],
    files:['data.txt'],artifacts:['data.txt'],criteria:[{type:'changed',path:'data.txt'}]};
  const b={...a,id:'b',priority:2,files:['result.txt'],artifacts:['../result.txt'],dependencies:['a'],
    criteria:[{type:'changed',path:'result.txt'}]};
  let calls=0;
  const engine=createProjectOrchestration({store,workspacePermissions:permissions,context:()=>65536,
    providers:()=>({}),tools:(_,registry)=>registry,model:{local(messages,options){
      if (!options.tools) {
        if (++calls===1) return {content:fenced({tasks:[a,b]})};
        assert.match(messages[0].content,/patches/);
        return {content:fenced({patches:[{field:'tasks[0].priority',value:1},{field:'tasks[1].artifacts[0]',value:'result.txt'}]})};
      }
      const {task}=JSON.parse(messages.find(m=>m.role==='user').content);
      return messages.some(m=>m.role==='tool') ? {content:'Готово'} :
        {toolCalls:[{id:task.id,name:'fs.write',arguments:{path:task.artifacts[0],content:'verified'}}]};
    }}});
  const run=await engine.start({convId,workspaceId,root,goal:'Подготовь материалы',config:settings(),providers:[]});
  assert.equal(run.tasks.length,2,JSON.stringify(run.errors));
  assert.equal(run.planningAttempts[0].issues.length,2);
  assert.equal(calls,2);
  assert.equal((await engine.resume(convId)).status,'done');
  assert.equal(fs.readFileSync(path.join(root,'result.txt'),'utf8'),'verified');
});

test('после открытия SQLite тот же запрос продолжает адресную правку и валидирует область заново',async t=>{
  const {store,reopen,convId,workspaceId,root,permissions}=setup(t);
  const input={convId,workspaceId,root,goal:'Подготовь материалы',config:settings({attempts:1}),providers:[],submissionId:'resume-one'};
  const task={id:'a',goal:'Собрать отчёт',priority:2,title:'Отчёт',model:'local',dependencies:[],
    files:['data.txt'],artifacts:['../data.txt'],criteria:[{type:'changed',path:'data.txt'}]};
  const engine=(store,local)=>createProjectOrchestration({store,workspacePermissions:permissions,context:()=>65536,
    providers:()=>({}),model:{local}});
  const first=await engine(store,()=>({content:fenced({tasks:[task]})})).start(input);
  assert.equal(first.status,'error');
  assert.equal(first.repairDraft.plan.tasks[0].goal,task.goal);
  const fix = value=>engine(reopen(),messages=>{
    assert.match(messages[0].content,/Исправь только поле tasks\[0\]\.artifacts\[0\]/);
    return {content:JSON.stringify({field:'tasks[0].artifacts[0]',value})};
  }).start(input);
  assert.equal((await fix('../still-outside')).status,'error');
  const corrected=await fix('data.txt');
  assert.equal(corrected.tasks[0].goal,task.goal);
  assert.equal(corrected.repairDraft,undefined);
});

test('llama HTTP и SSE — границы UTF-8, многострочный data, параллельные фрагменты и причины отказов',async t=>{
  let send;
  const server=createServer((req,res)=>{req.resume();send(res);});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const cfg=require('../core/config').getConfig().engine, before={...cfg};
  t.after(()=>{server.close();Object.assign(cfg,before);});
  Object.assign(cfg,{host:'127.0.0.1',port:server.address().port,backend:'llama'});
  const request=(stream=true)=>llm[stream?'chatStream':'chatComplete']([{role:'user',content:'Тест'}],{
    tools:[{type:'function',function:{name:'fs.write',parameters:{type:'object'}}}],maxTokens:512,thinking:'off'});
  const call=(index,id,args,name)=>({index,id,function:{name,arguments:args}});
  const args=JSON.stringify({content:'Я ЛИЧНОЕ'});
  const frame=(calls,finish_reason)=>JSON.stringify({choices:[{delta:{tool_calls:calls},finish_reason}]});
  const sse=(...frames)=>{send=res=>{
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    for(const value of frames) res.write('data: '+value+'\r\n\r\n');
    res.end('data: [DONE]\r\n\r\n');
  };};
  const calls=[call(0,'private-id',args,'fs.write')];
  sse(frame(calls,'tool_calls').replace(':[',':\r\ndata: ['));
  assert.deepEqual((await request()).toolCalls?.[0].arguments,JSON.parse(args));
  send=res=>{
    const buf=Buffer.from(JSON.stringify({choices:[{message:{tool_calls:calls},finish_reason:'tool_calls'}]}));
    const offset=buf.indexOf('Я')+1;
    res.write(buf.subarray(0,offset));
    setTimeout(()=>res.end(buf.subarray(offset)),20);
  };
  assert.deepEqual((await request(false)).toolCalls[0].arguments,JSON.parse(args));
  sse(JSON.stringify({choices:[{delta:{reasoning_content:'ЛИЧНОЕ'}}]}),
    frame([call(1,'private-id','{"content":"ЛИЧНОЕ','fs.write')]),
    frame([call(0,'other','{}','fs.list')]),frame([call(1,'private-id','!')],'length'));
  const damaged=await request();
  assert.equal(damaged.toolCalls,null);
  assert.equal(damaged.toolDiagnostic.slot,1);
  assert.equal(damaged.toolDiagnostic.json,'unexpected-end');
  assert.equal(damaged.toolDiagnostic.fragments,2);
  assert.equal(damaged.toolDiagnostic.finish,'length');
  assert.equal(damaged.toolDiagnostic.tool,'fs.write');
  assert.equal(damaged.toolDiagnostic.maxTokens,512);
  assert.ok(damaged.toolDiagnostic.reasoningBytes>0);
  assert.doesNotMatch(JSON.stringify([damaged.toolDiagnostic,damaged.argumentFault]),/ЛИЧНОЕ|private-id/);
  for(const [second,reason] of [
    [call(1,'private-id','{}','fs.write'),'id-index-conflict'],
    [call(0,'other','{}','fs.write'),'index-id-conflict'],
    [call(0,'private-id','x'),'invalid-object'],
  ]) {
    sse(frame(calls),frame([second],'tool_calls'));
    const reply=await request();
    assert.equal(reply.toolCalls,null);
    assert.equal(reply.argumentFault.reason,reason);
  }
  sse(frame([call(0,'x','{"a":','fs.write'),call(1,'y','{}','fs.list')]),frame([call(undefined,undefined,'1}')],'tool_calls'));
  assert.equal((await request()).argumentFault.reason,'ambiguous-index');
  send=res=>res.end(JSON.stringify({choices:[{message:{tool_calls:[call(0,'private-id','{"content":"ЛИЧНОЕ','fs.write')]},finish_reason:'stop'}]}));
  const nonstream=await request(false);
  assert.equal(nonstream.toolCalls,null);
  assert.equal(nonstream.toolDiagnostic.json,'unexpected-end');
  assert.equal(nonstream.argumentFault.origin,'HTTP');
  assert.doesNotMatch(JSON.stringify(nonstream.toolDiagnostic),/ЛИЧНОЕ|private-id/);
  sse(frame([call(0,'x','{"a":','fs.write'),call(1,'y','{}','fs.list')]),frame([call(undefined,'x','1}')],'tool_calls'));
  assert.deepEqual((await request()).toolCalls.map(c=>c.arguments),[{a:1},{}]);
});

test('диагностика шаблона использует только признаки из /props и сбрасывается при отключении',async t=>{
  const api=require('../core/engine-http');
  const current=require('../core/engine').apiEngine();
  const values=[];
  t.mock.method(api,'get',async()=>({data:{default_generation_settings:{max_output_tokens:16384,params:{n_predict:4096,reasoning_budget_tokens:0}},chat_template:'ЛИЧНОЕ {{tools}} {{message.tool_calls}}'}}));
  const probe=require('../main/workspace').createContextProbe((enabled,info)=>values.push(info));
  probe({...current,model:'fixture',running:true,modelLoaded:true});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(values.at(-1).tools,true);
  assert.equal(values.at(-1).calls,true);
  assert.equal(values.at(-1).outputLimit,16384);
  assert.doesNotMatch(JSON.stringify(values),/ЛИЧНОЕ/);
  probe({...current,running:false});
  assert.equal(values.at(-1),undefined);
});
