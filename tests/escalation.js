'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createStore } = require('../core/db');
const { settings } = require('../core/orchestrator');
const { createProjectOrchestration } = require('../main/project-orchestration');
const { createWorkspacePermissions } = require('../core/workspace-permissions');
const { createDelegation } = require('../core/provider-delegation');
const { validateSettings } = require('../core/model-network');
const { progressSnapshot } = require('../core/task-progress');
const { createWorkspace } = require('../main/workspace');

const task = { id:'one',title:'Материалы',goal:'Обработай данные',model:'local',priority:2,
  dependencies:[],files:['result.txt','source.txt','private.txt','credentials.txt'],artifacts:['result.txt'],
  criteria:[{type:'changed',path:'result.txt'},{type:'contains',path:'result.txt',text:'verified'}] };
const plan = {content:JSON.stringify({tasks:[task]})};
const write = content=>({toolCalls:[{id:'write',name:'fs.write',arguments:{path:'result.txt',content}}]});
const granted = {read:true,list:true,create:true,edit:true,share:true};
const config = {role:'coordinator',autoDelegate:true,maxProviderRequests:3,
  providers:[{id:'deepseek',model:'advisor',url:'https://example.test/v1',keyEnv:'LOKALAI_TEST_ADVISOR'}],
  escalation:{enabled:true,provider:'deepseek',threshold:2,budget:2,data:'snippets'}};

function setup(t, respond, options={}) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'advice-'));
  const root = path.join(home,'project');
  fs.mkdirSync(root);
  for (const [file,content] of Object.entries({'source.txt':'input = 42','private.txt':'password: HIDDEN','credentials.txt':'HIDDEN'})) {
    fs.writeFileSync(path.join(root,file),content);
  }
  const permissions = createWorkspacePermissions(path.join(home,'policy.json'));
  let store = createStore(path.join(home,'runs.sqlite'));
  const convId = store.createConversation();
  const workspaceId = permissions.add(root);
  permissions.set(workspaceId,{...granted,takeover:options.takeover,repairCalls:options.repairCalls,terminal:!!options.terminal,share:options.share ?? true});
  permissions.bind(convId,workspaceId);
  if (options.terminal) {
    fs.writeFileSync(path.join(root,'probe.js'),'const ok = true;');
    const scope = permissions.scope(workspaceId);
    const registry = require('../core/tools').buildTools({}, {scope});
    scope.rememberCommand(registry.get('terminal.run').safeCommand(options.terminal).key, 'session');
  }
  const cfg = validateSettings({...config,maxProviderRequests:options.max || 3,providers:[{...config.providers[0],tools:options.native}],escalation:{...config.escalation,...options.policy}});
  const requests = [];
  const local = [];
  let dialogs = 0;
  const service = createDelegation({file:path.join(home,'providers.sqlite'),settings:()=>cfg,
    authorize:()=>{dialogs++;return false;},resolve:()=>({...cfg.providers[0],apiKey:'mock',...options.target}),
    client:{async chatComplete(messages,opts){
      requests.push(messages.at(-1).content);
      if (options.target) return require('../core/llm').chatComplete(messages,opts);
      if (requests.length>1 && options.external) return options.external(requests.length,opts);
      if (options.offline) throw new Error('HTTP 503 HIDDEN');
      return {content:'Совет: проверь структуру входа',usage:{total_tokens:57},finishReason:'stop'};
    }}});
  t.after(async()=>{assert.equal(dialogs,0);await service.stop();store.close();fs.rmSync(home,{recursive:true,force:true});});
  const policyPath = path.join(home,'tools.json');
  fs.writeFileSync(policyPath,JSON.stringify({'fs.edit':'allow','terminal.run':'allow','fs.read':options.readMode || 'allow','fs.write':'allow','delegate.ask':options.policyMode || 'allow'}));
  const workspace = createWorkspace({policyPath,emit(){},getWindow:()=>{dialogs++;}});
  const open = ()=>createProjectOrchestration({store,workspacePermissions:permissions,context:()=>options.context || 65536,
    reasoningSupport:()=>true,templateInfo:()=>({thinking:true}),
    providers:()=>cfg,toolMode:workspace.mode,
    tools:(id,tools,signal,scope,unattended,observe)=>workspace.turn(id,observe).tools(tools,signal,scope,true,true,unattended),
    model:{advisor:(id,signal,count,approval,nativeTools,budget)=>service.turn(String(id),signal,count,approval,nativeTools,budget).tools.find(t=>t.name==='delegate.ask'),
      local(messages,opts) {
        const advice = messages.some(m=>m.content?.includes('проверь структуру входа'));
        local.push({advice,stage:!!opts.tools});
        if (opts.tools && options.stream) return require('../core/llm').chatStream(messages,opts);
        return respond({opts,messages,advice,stage:!!opts.tools,n:local.filter(x=>x.stage).length,permissions,workspaceId});
      }}});
  let engine = open();
  return {requests,local,reopen(snapshot) {
    store.saveOrchestration(snapshot);
    store.close();
    store=createStore(path.join(home,'runs.sqlite'));
    engine=open();
    return engine;
  },get store(){return store;},convId,workspaceId,root,engine,cfg,permissions,service,async run(){
    const initial = await engine.start({level:options.level,signal:new AbortController().signal,convId,workspaceId,root,goal:options.goal || 'Подготовь материалы',config:settings({
      mode:'autonomous',attempts:2,noProgress:3,steps:9,...options.runtime}),providers:[]});
    if (options.restart) {
      store.close();
      store=createStore(path.join(home,'runs.sqlite'));
      engine=open();
      assert.equal(engine.get(convId).level,options.level);
      assert.equal(engine.get(convId).id,initial.id);
    }
    return initial.tasks.length ? engine.resume(convId) : initial;
  }};
}

test('повторные неверные аргументы → delegate.ask → локальная запись → проверка и журнал SQLite', async t=>{
  const f = setup(t,({stage,advice,n})=>!stage ? plan : advice ? write('verified') :
    n<3 ? {toolCalls:[{id:'invalid'+n,name:'fs.write',arguments:{path:'result.txt',unknown:n}}]} : {content:'Готово'});
  const run = await f.run();
  assert.equal(f.requests.length,1,JSON.stringify([run.errors,run.consultations,run.tasks[0]?.progressDiagnostics?.map(d=>d.cause)]));
  assert.equal(run.status,'done',JSON.stringify(run.errors));
  assert.match(f.requests[0],/fs.write/);
  assert.match(f.requests[0],/argumentShape/);
  assert.doesNotMatch(f.requests[0],/undefined/);
  assert.match(f.requests[0],/input = 42/);
  assert.doesNotMatch(f.requests[0],/HIDDEN|\.env|password/);
  assert.equal(run.providerTokens,57);
  const [event] = progressSnapshot(f.store.getOrchestration(f.convId)).consultations;
  assert.equal(event.status,'Этап проверен');
  assert.equal(event.repair.executed,true);
  assert.equal(event.repair.name,'fs.write');
  assert.ok(run.tasks[0].actions.some(a=>a.id===event.actionId && a.name==='delegate.ask'));
  assert.equal(fs.readFileSync(path.join(f.root,'result.txt'),'utf8'),'verified');
});

test('нет прогресса — один совет без фиктивного завершения и повторной отправки', async t=>{
  const f = setup(t,({stage})=>stage ? {content:'Готово'} : plan);
  const run = await f.run();
  assert.equal(f.requests.length,1,JSON.stringify(run.consultations));
  assert.equal(run.status,'blocked');
  assert.equal(run.consultations[0].status,'Этап не прошёл проверку');
  assert.ok(f.local.some(m=>m.advice));
});

test('сломанный план исправляет локальная модель, совет не становится планом', async t=>{
  const f = setup(t,({stage,advice,n})=>!stage ? advice ? {content:JSON.stringify({field:'tasks[0].criteria',value:task.criteria})} :
    {content:JSON.stringify({tasks:[{...task,criteria:[]}]})} : n===1 ? write('verified') : {content:'Готово'});
  const run = await f.run();
  assert.equal(run.status,'done',JSON.stringify([run.errors,run.consultations]));
  assert.equal(run.consultations[0].status,'План прошёл проверку');
  assert.deepEqual(run.planningAttempts.map(a=>a.source),['local','local','local']);
  assert.equal(run.providerRequests,1);
});

for (const options of [{offline:true},{readMode:'deny'},{share:false},{policyMode:'deny'},{policyMode:'confirm'},{policy:{enabled:false}},{runtime:{mode:'project'}}]) {
  test('локальное восстановление при '+JSON.stringify(options),async t=>{
    const f = setup(t,({stage,n})=>!stage ? plan : n===3 ? write('verified') : {content:'Попробую иначе'},options);
    const run = await f.run();
    assert.equal(f.requests.length,options.offline ? 1 : 0);
    const decisions = progressSnapshot(f.store.getOrchestration(f.convId)).escalationDecisions;
    const expected = options.policyMode ? 'delegate.ask · ' + options.policyMode :
      options.runtime ? 'автономный режим' : options.policy ? 'выключена' :
      options.readMode ? 'fs.read' : options.offline ? '503' : 'всех использованных папок';
    assert.ok(decisions.some(d=>d.status.includes(expected)),JSON.stringify(decisions));
    if (options.offline) assert.match(run.consultations[0].status,/503/);
    assert.equal(run.status,'done',JSON.stringify(run.errors));
    assert.doesNotMatch(JSON.stringify(run.consultations||[]),/HIDDEN/);
  });
}

test('расход консультаций на план и выполнение общий, диагностика без текстов',async t=>{
  const f = setup(t,({stage,advice})=>stage ? {content:'Готово'} : advice ? plan : {content:'{'},
    {policy:{budget:1,data:'diagnostics'}});
  const run = await f.run();
  assert.equal(f.requests.length,1);
  assert.doesNotMatch(f.requests[0],/материалы|input =|source.txt|result.txt/);
  assert.ok(run.consultations.some(e=>/Бюджет/.test(e.status)),JSON.stringify(run.consultations));
  assert.equal(run.status,'blocked');
});

test('повторная ошибка синтаксиса кода — локальная правка после совета и реальная проверка vm.Script',async t=>{
  const file = 'module.js';
  const build = {content:JSON.stringify({tasks:[{...task,files:[file],artifacts:[file],
    criteria:[{type:'changed',path:file},{type:'javascript',path:file}]}]})};
  const f = setup(t,({stage,n,advice})=>{
    if (!stage) return build;
    if (advice || n===1 || n===3) return {toolCalls:[{id:'step'+n,name:'fs.write',
      arguments:{path:file,content:advice ? 'const value = 2;' : 'const value'+n+' = ;'}}]};
    return {content:'Готово'};
  });
  const result = await f.run();
  assert.equal(result.status,'done',JSON.stringify(result.errors));
  assert.equal(f.requests.length,1);
  assert.match(f.requests[0],/javascript/);
  assert.equal(fs.readFileSync(path.join(f.root,file),'utf8'),'const value = 2;');
  assert.equal(result.consultations[0].status,'Этап проверен');
});

test('отзыв share во время выполнения запрещает дальнейшие консультации',async t=>{
  const f = setup(t,({stage,n,permissions,workspaceId})=>{
    if (!stage) return plan;
    if (n===2) permissions.set(workspaceId,{...granted,share:false});
    return n===3 ? write('verified') : {content:'Попробую иначе'};
  });
  const result = await f.run();
  assert.equal(result.status,'done');
  assert.equal(f.requests.length,0);
  assert.match(result.consultations[0].status,/не разрешена/);
});

test('порог и профиль сохраняются в настройках, некорректное согласие отклоняется',()=>{
  const parsed = validateSettings(config);
  assert.deepEqual(validateSettings(JSON.parse(JSON.stringify(parsed))).escalation,config.escalation);
  assert.equal(validateSettings({}).escalation,undefined);
  for (const override of [{provider:'unknown'},{threshold:0},{data:'all'},{budget:21}]) {
    assert.throws(()=>validateSettings({...config,escalation:{...config.escalation,...override}}),/консультаций/);
  }
});

const goal = 'Этапы\n1. Собери материалы\n2. Проверь материалы';
test('nightly.153 — неполное покрытие, консультация только с номерами, проверка исправленного плана',async t=>{
  const f = setup(t,({messages,stage,n,advice})=>{
    if (stage) return n===1 ? write('verified') : {content:'Готово'};
    if (advice) assert.match(messages.at(-1).content,/Добавь исполнение пунктов ТЗ 2/);
    return {content:JSON.stringify({tasks:[{...task,covers:advice?[1,2]:[1]}]})};
  },{goal,policy:{data:'diagnostics',budget:3}});
  const run = await f.run();
  assert.equal(run.status,'done',JSON.stringify(run.errors));
  assert.equal(f.requests.length,1);
  assert.match(f.requests[0],/"missingStages":\[2\]/);
  assert.doesNotMatch(f.requests[0],/Проверь материалы|result.txt/);
  const snapshot = f.store.getOrchestration(f.convId);
  assert.match(snapshot.planningAttempts[0].escalation,/1 из 2/);
  assert.match(snapshot.planningAttempts[1].escalation,/Запуск/);
  assert.equal(progressSnapshot(snapshot).escalationDecisions[1].provider,'deepseek');
});

test('nightly.153 — четыре отказа с объяснением режима, без передачи данных',async t=>{
  const f = setup(t,()=>plan,{goal,runtime:{mode:'project',attempts:4}});
  const run = await f.run();
  assert.equal(run.planningAttempts.length,4);
  assert.equal(run.tasks.length,0);
  assert.equal(f.requests.length,0);
  assert.match(run.planningAttempts[3].escalation,/полностью автономный/);
  const {checkCoverage,specification} = require('../core/orchestrator');
  assert.throws(()=>checkCoverage({specification:specification(goal)},[task]),error=>{
    const report = require('../core/orchestrator-diagnostics').report(error,'plan-validation');
    assert.equal(report.reason,'missing-stage-coverage');
    assert.deepEqual(report.missingStages,[2]);
    assert.doesNotMatch(JSON.stringify(report),/Проверь материалы/);
    return true;
  });
});

test('ТЗ → план → выполнение делят бюджет, после сбоя черновика не передаётся текст', async t=>{
  const f = setup(t,({stage,n})=>!stage ? plan : n===3 ? write('verified') : {content:'Проверяю'},
    {policy:{data:'diagnostics',budget:1}});
  const policy=settings({mode:'autonomous',noProgress:3,steps:9});
  const args={convId:f.convId,workspaceId:f.workspaceId,policy,original:'Личная цель',answers:[],context:{},
    mode:'auto',signal:new AbortController().signal};
  let calls=0;
  const {spec,recovery}=await f.engine.compileIntent({...args,generate(messages) {
    calls++;
    const request = JSON.parse(messages.at(-1).content);
    if (calls===2) assert.deepEqual(request.repair.issues.map(i=>i.field),['requirements[1]','criteria[0]']);
    return {content:calls===1 ? '{"kind":"multi-step","goal":"Верная цель","requirements":["Сохранить",42],"criteria":[{}]}' :
      calls===2 ? '{"broken":' : '{"goal":"Замена","requirements":["Удалено","Проверить"],"criteria":["Проверено"]}',usage:{total_tokens:12}};
  }});
  assert.equal(calls,3);
  assert.equal(spec.original,args.original);
  assert.equal(spec.goal,'Верная цель');
  assert.deepEqual(spec.requirements,['Сохранить','Проверить']);
  assert.equal(recovery.localTokens,36);
  assert.equal(f.requests.length,1);
  assert.doesNotMatch(f.requests[0],/Личная цель|Верная цель|Сохранить|HIDDEN/);
  f.store.saveIntent(f.convId,{submitted:true,workspaceId:f.workspaceId,recovery});
  const run=await f.engine.start({...args,config:policy,goal:spec.goal,root:f.root,providers:[],submissionId:recovery.id});
  assert.equal(run.providerRequests,1);
  assert.equal(run.consultations[0].status,'ТЗ прошло проверку');
  const end=await f.engine.resume(f.convId);
  assert.equal(end.status,'done',JSON.stringify(end.errors));
  assert.equal(f.requests.length,1);
  assert.ok(end.consultations.some(e=>/Бюджет/.test(e.status)));
});

test('прерванная партия инструментов после локальной правки восстанавливается через консультацию',async t=>{
  const f=setup(t,({stage,advice,n})=>!stage ? plan : advice ? write('verified') :
    n<=2 ? {finishReason:'incomplete-tool-call'} : {content:'Готово'});
  const run=await f.run();
  assert.equal(run.status,'done',JSON.stringify([run.errors,run.consultations]));
  assert.equal(f.requests.length,1);
  assert.equal(fs.readFileSync(path.join(f.root,'result.txt'),'utf8'),'verified');
});

test('повтор после совета → проверка терминала → продолжение без второй консультации', async t=>{
  const terminal = {cmd:'node --check probe.js',cwd:'.'};
  const f = setup(t,({stage,n,advice,messages})=>{
    if (!stage) return plan;
    if (n <= 4) {
      if (n >= 3) {
        assert.ok(advice);
        assert.match(messages.at(-1).content,/Исправь вызов terminal.run.*cmd/);
      }
      return {toolCalls:[{id:'cli'+n,name:'terminal.run',arguments:[{}, {command:'PRIVATE'}, {cwd:'.'}, terminal][n-1]}]};
    }
    assert.ok(!advice);
    if (n === 5) {
      const result = JSON.parse(messages.at(-1).content);
      assert.equal(result.result.exit,0);
      return write('verified');
    }
    return {content:'Готово'};
  },{terminal});
  const run = await f.run();
  assert.equal(run.status,'done',JSON.stringify(run.errors));
  assert.equal(f.requests.length,1);
  assert.doesNotMatch(f.requests[0],/PRIVATE|undefined/);
  assert.match(f.requests[0],/"unknown":1/);
  const event = f.store.getOrchestration(f.convId).consultations[0];
  assert.equal(event.status,'Этап проверен');
  assert.ok(event.repair.executed);
  assert.ok(run.tasks[0].actions.some(a=>a.id===event.repair.actionId && a.name==='terminal.run' && a.state==='completed'));
  assert.equal(fs.readFileSync(path.join(f.root,'result.txt'),'utf8'),'verified');
});

test('успех альтернативного инструмента не доказывает исправление ошибочного вызова', async t=>{
  const f = setup(t,({stage,n,advice})=>!stage ? plan : n<3 ?
    {toolCalls:[{id:'invalid'+n,name:'fs.read',arguments:{unknown:n}}]} :
    advice ? write('verified') : {content:'Готово'});
  const run = await f.run();
  assert.equal(run.status,'done');
  assert.match(run.consultations[0].status,/исправление вызова не подтверждено/);
  assert.ok(!run.consultations[0].repair.executed);
});

test('пропуск arguments адаптером блокирует партию до диспетчеризации', ()=>{
  const {badToolBatch} = require('../core/generation-loop');
  assert.ok(badToolBatch({toolCalls:[{name:'fs.write',arguments:{}},{name:'terminal.run'}]}));
  assert.ok(!badToolBatch({toolCalls:[{name:'system.environment',arguments:{}}]}));
});

test('корректный формат после совета не доказывает исполнение при отказе или ошибке процесса', ()=>{
  const {observeRepair,settle} = require('../core/escalation');
  for (const result of [{ok:false,phase:'policy',code:'ACCESS_DENIED'},
    {ok:false,phase:'execution',code:'COMMAND_FAILED'}, {ok:true,phase:'completed',result:{cached:true}}]) {
    const event = {status:'Передано исполнителю',task:'one',repair:{name:'tool',retry:true}};
    observeRepair(event,{...result,name:'tool',actionId:'check'});
    assert.equal(event.repair.executed,false);
    assert.equal(event.repair.retry,false);
    settle({consultations:[event]},task,'Этап не прошёл проверку');
    assert.equal(event.status,'Этап не прошёл проверку');
  }
});

test('совет после повреждённой партии остаётся на локальную правку без повторной отправки',async t=>{
  const requests=[];
  const server=require('node:http').createServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req) chunks.push(chunk);
    const {messages}=JSON.parse(Buffer.concat(chunks));
    const n=requests.push(messages);
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const frame=(delta,finish_reason)=>res.write('data: '+JSON.stringify({choices:[{delta,finish_reason}]})+'\n\n');
    if (n===5) frame({content:'Готово'},'stop');
    else {
      const fixed=n===4 && messages.some(m=>m.content?.includes('проверь структуру входа'));
      const call=(index,args)=>({index,id:'private-'+n+'-'+index,function:{name:'fs.write',arguments:args}});
      frame({reasoning_content:'ЛИЧНОЕ'});
      if (fixed) frame({tool_calls:[call(0,JSON.stringify({path:'result.txt',content:'verified'}))]},'tool_calls');
      else {
        frame({tool_calls:[call(0,JSON.stringify({path:'source.txt',content:'WRONG'})),call(1,'{"path":')]});
        frame({tool_calls:[{index:1,function:{arguments:'"ЛИЧНОЕ'}}]},'tool_calls');
      }
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  await require('node:events').once(server,'listening');
  const cfg=require('../core/config').getConfig().engine, before={...cfg};
  t.after(()=>{server.close();Object.assign(cfg,before);});
  Object.assign(cfg,{host:'127.0.0.1',port:server.address().port,backend:'llama'});
  const f=setup(t,()=>plan,{stream:true,policy:{data:'diagnostics'}});
  const run=await f.run();
  assert.equal(run.status,'done',JSON.stringify(run.errors));
  assert.equal(f.requests.length,1);
  assert.equal(requests.length,5);
  for (const i of [2,3]) assert.ok(requests[i].some(m=>m.content?.includes('проверь структуру входа')));
  assert.match(JSON.stringify(requests[3]),/один вызов.*полным JSON/);
  const trace=f.store.getOrchestration(f.convId).tasks[0].progressDiagnostics[0].request;
  assert.equal(trace.toolDiagnostic.finish,'tool_calls');
  assert.equal(trace.toolDiagnostic.slot,1);
  assert.equal(trace.toolDiagnostic.json,'unexpected-end');
  assert.doesNotMatch(JSON.stringify(trace)+f.requests[0],/private-1|ЛИЧНОЕ|WRONG/);
  assert.doesNotMatch(f.requests[0],/reasoningBytes|completionTokens|toolDiagnostic/);
  assert.equal(run.consultations[0].repair.executed,true);
  assert.equal(fs.readFileSync(path.join(f.root,'source.txt'),'utf8'),'input = 42');
  assert.equal(fs.readFileSync(path.join(f.root,'result.txt'),'utf8'),'verified');
});

test('четыре уровня — перезапуск, консультация, редактирование, проверка Node и HTTP-приложение',async t=>{
  let catalog;
  const budgets=[];
  for(const level of Object.keys(require('../core/generation').levels)) {
    const terminal={cmd:'node --check probe.js',cwd:'.'};
    const backend="module.exports=require('node:http').createServer((req,res)=>res.end('verified'));";
    const files=['probe.js','backend.js'];
    const f=setup(t,({stage,n,advice,opts,messages})=>{
      if(!stage) return {content:JSON.stringify({tasks:[{...task,files,artifacts:files,
        criteria:files.flatMap(path=>[{type:'changed',path},{type:'javascript',path}])}]})};
      catalog??=opts.tools;
      assert.deepEqual(opts.tools,catalog);
      if(n===1) budgets.push(opts.reasoningBudgetTokens);
      const call=(name,args)=>({toolCalls:[{id:'a'+n,name,arguments:args}]});
      if(n<=2) return call('fs.edit',{path:'probe.js',unknown:n});
      if(n===3) {
        assert.ok(advice);
        return call('fs.edit',{path:'probe.js',before:'const ok = true;',after:'const ok = 42;'});
      }
      if(n===4) return call('terminal.run',terminal);
      if(n===5) {
        assert.equal(JSON.parse(messages.at(-1).content).result.exit,0);
        return call('fs.write',{path:'backend.js',content:backend});
      }
      return {content:'Готово'};
    },{level,terminal,restart:true});
    const rights=f.permissions.get(f.workspaceId).permissions;
    const run=await f.run();
    assert.equal(run.status,'done',JSON.stringify(run.errors));
    assert.deepEqual(f.permissions.get(f.workspaceId).permissions,rights);
    assert.equal(run.level,level);
    assert.equal(f.requests.length,1);
    assert.ok(run.consultations[0].repair.executed);
    assert.equal(fs.readFileSync(path.join(f.root,'probe.js'),'utf8'),'const ok = 42;');
    const file=path.join(f.root,'backend.js');
    assert.equal(fs.readFileSync(file,'utf8'),backend);
    const server=require(file);
    try {
      server.listen(0,'127.0.0.1');
      await require('node:events').once(server,'listening');
      assert.equal(await (await fetch('http://127.0.0.1:'+server.address().port)).text(),'verified');
    } finally { server.close(); }
  }
  assert.equal(budgets[0],0);
  assert.ok(budgets.slice(1).every((n,i)=>n>budgets[i]),JSON.stringify(budgets));
});

test('прямое действие использует журнал задачи и общий лимит delegate.ask',async t=>{
  const f=setup(t,()=>{throw new Error('План не нужен');});
  const run={id:'direct',lane:'chat',convId:f.convId,tasks:[]};
  const signal=new AbortController().signal;
  const delegated=f.service.turn(String(f.convId),signal,2);
  const scope=f.permissions.scope(f.workspaceId);
  const registry=require('../core/tools').buildTools({}, {scope});
  const schemas=registry.openai();
  const feedback=f.engine.directRecovery({run,scope,schemas,names:registry.names(),prompt:'Проверь данные',
    policy:settings({mode:'autonomous'}),signal,delegated,save(){},steps:9});
  for(let i=0;i<2;i++) {
    await feedback.prepare([],{tools:schemas});
    feedback.response({toolCalls:[{name:'fs.read',arguments:{}}]});
    feedback.observe({kind:'tool',name:'fs.read',args:{},ok:false,phase:'validation',code:'INVALID_TOOL_ARGUMENTS'});
  }
  const messages=await feedback.prepare([],{tools:schemas});
  assert.match(messages.at(-1).content,/проверь структуру входа/);
  assert.equal(f.requests.length,1);
  assert.equal(delegated.count(),3);
  assert.ok(run.actions.some(a=>a.name==='delegate.ask'));
  await assert.rejects(delegated.plan('deepseek','проверка'),/лимит/);
  feedback.finish();
  assert.equal(run.consultations[0].status,'Исправление не подтверждено');
});

const takeoverOptions={takeover:true,max:7,policy:{mode:'execute',budget:6,tokenLimit:90000}};
const incorrect=n=>({toolCalls:[{id:'bad'+n,name:'fs.write',arguments:{path:'result.txt',unknown:n}}]});
const response=obj=>({content:JSON.stringify(obj),finishReason:'stop',usage:{total_tokens:68}});
const repair={name:'fs.write',arguments:{path:'result.txt',content:'verified'}};
const localTurns=({stage,n})=>!stage ? plan : n<=3 ? incorrect(n) : {content:'Готово'};

test('консультация → внешняя правка → штатная запись → локальная проверка',async t=>{
  const f=setup(t,localTurns,{...takeoverOptions,repairCalls:true,takeover:false,
    policy:{...takeoverOptions.policy,mode:'repair'},external:()=>response(repair)});
  const run=await f.run();
  assert.equal(run.status,'done',JSON.stringify([run.consultations,run.errors]));
  assert.equal(f.requests.length,2);
  assert.equal(run.providerTokens,125);
  assert.equal(run.consultations[1].result.ok,true);
  assert.match(run.consultations[1].closed,/проверка/);
  assert.equal(fs.readFileSync(path.join(f.root,'result.txt'),'utf8'),'verified');
});

test('исполнитель получает результаты и меняет инструмент, контекст ограничен, журнал переживает открытие БД',async t=>{
  const calls=[{name:'fs.write',arguments:{}},{name:'fs.read',arguments:{path:'source.txt'}},repair];
  const f=setup(t,localTurns,{...takeoverOptions,external:()=>response(calls.shift()),restart:true});
  const run=await f.run();
  assert.equal(run.status,'done',JSON.stringify([run.consultations,run.errors]));
  assert.deepEqual(run.consultations.map(e=>e.level),['advice','repair','execute','execute']);
  assert.match(f.requests[3],/"fs.read",true/);
  assert.doesNotMatch(f.requests.join(''),/HIDDEN|credentials.txt/);
  assert.equal(run.tasks[0].actions.filter(a=>a.name==='fs.write'&&a.state==='completed').length,1);
  assert.equal(f.store.getOrchestration(f.convId).consultations[3].result.ok,true);
  assert.equal(f.local.filter(c=>c.stage).length,3);
  assert.equal(run.consultations.at(-1).outcome,'Этап проверен');
});

for (const overrides of [{takeover:false},{policy:{...takeoverOptions.policy,budget:1}},
  {max:1},{policy:{...takeoverOptions.policy,tokenLimit:20}},{offline:true},{policyMode:'deny'}]) {
  test('нет передачи управления без допуска или бюджета '+JSON.stringify(overrides), async t=>{
    const f=setup(t,({stage,n})=>!stage ? plan : n<=3 ? incorrect(n) : n===4 ? write('verified') : {content:'Готово'},
      {...takeoverOptions,...overrides});
    const run=await f.run();
    assert.equal(run.status,'done',JSON.stringify(run.errors));
    assert.ok(f.requests.length<=1);
    assert.ok(run.escalationDecisions.length);
    assert.equal(f.store.getOrchestration(f.convId).status,'done');
  });
}

test('запрещённое предложение исполнителя не исполняется и не повышает права',async t=>{
  const f=setup(t,({stage,n})=>!stage ? plan : n<=3 ? incorrect(n) : n===4 ? write('verified') : {content:'Готово'},
    {...takeoverOptions,external:()=>response({name:'fs.delete',arguments:{path:'source.txt'}})});
  const run=await f.run();
  assert.equal(run.status,'done');
  assert.equal(f.requests.length,3);
  assert.ok(run.consultations[2].invalid);
  assert.equal(fs.readFileSync(path.join(f.root,'source.txt'),'utf8'),'input = 42');
  assert.ok(!run.tasks[0].actions.some(a=>a.name==='fs.delete'));
});

test('SSE llama → неверные аргументы → совет HTTPS → нативный tool_call → журнал → проверка',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'takeover-'));
  const cert=path.join(dir,'cert.pem'), key=path.join(dir,'key.pem');
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  require('node:child_process').execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1',
    '-subj','/CN=Test','-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert],{stdio:'ignore'});
  const ca=fs.readFileSync(cert);
  const external=[], requests=[];
  const provider=require('node:https').createServer({cert:ca,key:fs.readFileSync(key)},async(req,res)=>{
    const chunks=[];
    for await(const chunk of req) chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks));
    external.push(body);
    const message=body.tools?{content:null,tool_calls:[{id:'one',type:'function',function:{
      name:body.tools[0].function.name,arguments:JSON.stringify(repair.arguments)}}]}:{content:'Проверь схему и исправь вызов'};
    res.end(JSON.stringify({choices:[{message,finish_reason:body.tools?'tool_calls':'stop'}],usage:{total_tokens:90}}));
  });
  const server=require('node:http').createServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req) chunks.push(chunk);
    const n=requests.push(JSON.parse(Buffer.concat(chunks)));
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const frame=(delta,finish_reason)=>res.write('data: '+JSON.stringify({choices:[{delta,finish_reason}]})+'\n\n');
    if(n===4) frame({content:'Проверено'},'stop');
    else {
      frame({reasoning_content:'HIDDEN'});
      frame({tool_calls:[{index:0,id:'call-'+n,function:{name:'fs.write',arguments:'{"path":'}}]});
      frame({tool_calls:[{index:0,function:{arguments:'"result.txt"}'}}]},'tool_calls');
    }
    res.end('data: [DONE]\n\n');
  });
  for (const s of [server,provider]) {
    s.listen(0,'127.0.0.1');
    await require('node:events').once(s,'listening');
    t.after(()=>s.close());
  }
  const engine=require('../core/config').getConfig().engine, old={...engine};
  t.after(()=>Object.assign(engine,old));
  Object.assign(engine,{host:'127.0.0.1',port:server.address().port,backend:'llama'});
  const f=setup(t,()=>plan,{...takeoverOptions,stream:true,native:true,
    target:{url:'https://127.0.0.1:'+provider.address().port+'/v1',ca}});
  const run=await f.run();
  assert.equal(run.status,'done',JSON.stringify([run.errors,run.consultations]));
  assert.equal(external.length,2);
  assert.equal(external[1].tools.length,1);
  assert.match(external[1].tools[0].function.name,/^tool_/);
  assert.match(f.requests[0],/"unchanged":true/);
  assert.match(f.requests[0],/SSE, фрагментов 2/);
  assert.doesNotMatch(JSON.stringify(external),/HIDDEN/);
  assert.equal(requests.length,4);
  assert.equal(run.consultations.at(-1).result.ok,true);
});

test('прерванная передача после записи не повторяет действие и не расходует запрос повторно',async t=>{
  let snapshot;
  const f=setup(t,ctx=>{
    if(ctx.stage && ctx.n===4) snapshot=f.store.getOrchestration(f.convId);
    return localTurns(ctx);
  },{...takeoverOptions,external:()=>response(repair)});
  const first=await f.run();
  assert.equal(first.status,'done');
  assert.equal(snapshot.status,'running');
  const before=fs.statSync(path.join(f.root,'result.txt')).mtimeMs;
  const reopened=f.reopen(snapshot);
  assert.equal(reopened.get(f.convId).status,'paused');
  const run=await reopened.resume(f.convId);
  assert.equal(run.status,'done',JSON.stringify(run.errors));
  assert.equal(f.requests.length,2);
  assert.equal(fs.statSync(path.join(f.root,'result.txt')).mtimeMs,before);
  assert.equal(run.tasks[0].actions.filter(a=>a.name==='fs.write'&&a.state==='completed').length,1);
});

test('авария адаптера исключает внешнее исполнение, расходы ограничены до отправки',async t=>{
  const f=setup(t,({stage,n})=>!stage?plan:n<=2?{finishReason:'incomplete-tool-call',
    argumentFault:{origin:'adapter',reason:'missing-arguments'}}:write('verified'),takeoverOptions);
  await f.run();
  assert.equal(f.requests.length,0);
  const g=setup(t,localTurns,{...takeoverOptions,policy:{...takeoverOptions.policy,price:50,costLimit:0.0001}});
  await g.run();
  assert.equal(g.requests.length,0);
  assert.ok(g.store.getOrchestration(g.convId).escalationDecisions.some(e=>/денежный/.test(e.status)));
});

test('семантический цикл без вызова → совет → другая стратегия → подтверждённый результат',async t=>{
  const f=setup(t,({stage,n})=>!stage?plan:{content:'Продолжаю анализ',
    reasoning:n%2 ? 'Переменная window исчезла при смене вкладки, нужно заново собрать результаты.' :
      'После навигации контекст страницы уничтожен, JavaScript variable missing, возможно повторить сбор.'},
    {...takeoverOptions,external:()=>response(repair)});
  const run=await f.run();
  assert.equal(run.status,'done',JSON.stringify([run.consultations,run.errors]));
  assert.equal(f.requests.length,2);
  assert.equal(run.consultations.at(-1).level,'execute');
  assert.ok(run.tasks[0].strategyRecovery);
  assert.equal(fs.readFileSync(path.join(f.root,'result.txt'),'utf8'),'verified');
});

test('неполная партия → исчерпание локального исправления → совет и правка в той же попытке',async t=>{
  const bad={finishReason:'incomplete-tool-call',argumentFault:{origin:'SSE',reason:'invalid-object'},
    toolDiagnostic:{tool:'fs.write',finish:'tool_calls'}};
  const f=setup(t,({stage,n})=>!stage?plan:n<=3?bad:{content:'Готово'},
    {...takeoverOptions,external:()=>response(repair)});
  const run=await f.run();
  assert.equal(run.status,'done',JSON.stringify([run.consultations,run.errors]));
  assert.equal(run.tasks[0].attempts,1);
  assert.equal(f.requests.length,2);
  assert.equal(run.consultations[1].level,'repair');
});

test('смена прав во время передачи блокирует предложение до вызова',async t=>{
  const f=setup(t,({stage,n})=>!stage?plan:n<=3?incorrect(n):n===4?write('verified'):{content:'Готово'},
    {...takeoverOptions,external:()=>{
      f.permissions.set(f.workspaceId,granted);
      return response({name:'fs.write',arguments:{path:'result.txt',content:'WRONG'}});
    }});
  const run=await f.run();
  assert.equal(run.status,'done');
  assert.equal(run.tasks[0].actions.filter(a=>a.name==='fs.write'&&a.state==='completed').length,1);
  assert.equal(run.consultations.filter(e=>e.result).length,0);
});

test('после возврата локальный повтор уже выполненной записи не доходит до диспетчера',async t=>{
  const f=setup(t,({stage,n})=>!stage?plan:n<=3?incorrect(n):n===4?write('verified'):{content:'Готово'},
    {...takeoverOptions,external:()=>response(repair)});
  const run=await f.run();
  assert.equal(run.status,'done',JSON.stringify(run.errors));
  const actions=run.tasks[0].actions.filter(a=>a.name==='fs.write'&&a.state==='completed');
  assert.equal(actions.length,1);
  assert.equal(actions[0].executor,'deepseek');
});

test('исполнитель недоступен после совета, локальная альтернатива сохраняет результаты',async t=>{
  const f=setup(t,({stage,n})=>!stage?plan:n<=3?incorrect(n):n===4?write('verified'):{content:'Готово'},
    {...takeoverOptions,external:()=>{throw new Error('HTTP 503');}});
  const run=await f.run();
  assert.equal(run.status,'done');
  assert.equal(f.requests.length,2);
  assert.match(run.consultations.at(-1).status,/503/);
  assert.equal(run.providerRequests,2);
});

test('nightly.160 — reasoning-limit, length на 4096/4096, полная партия на 8192 без внешних запросов',async t=>{
  const bodies=[];
  const content='verified\n'+require('node:crypto').randomBytes(13200).toString('base64');
  const raw=JSON.stringify({path:'result.txt',content});
  const server=require('node:http').createServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req) chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks));
    const n=bodies.push(body);
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const frame=(delta,finish_reason,usage)=>res.write('data: '+JSON.stringify({choices:[{delta,finish_reason}],usage})+'\n\n');
    const call=(i,args)=>({index:i,id:'call-'+n+'-'+i,function:{name:'fs.write',arguments:args}});
    if(n===1) frame({reasoning_content:'a'.repeat(8000)});
    else if(n===2) {
      frame({tool_calls:[call(0,JSON.stringify({path:'source.txt',content:'WRONG'})),call(1,raw.slice(0,6000))]});
      frame({tool_calls:[{index:1,function:{arguments:raw.slice(6000,14772)}}]},'length',
        {completion_tokens:4096,prompt_tokens:1234,total_tokens:5330});
    } else if(n===3) {
      frame({tool_calls:[call(0,raw.slice(0,9000))]});
      frame({tool_calls:[{index:0,function:{arguments:raw.slice(9000)}}]},'tool_calls',
        {completion_tokens:5300,total_tokens:6800});
    } else frame({content:'Готово'},'stop');
    res.end('data: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  await require('node:events').once(server,'listening');
  const engine=require('../core/config').getConfig().engine, old={...engine};
  t.after(()=>{server.close();Object.assign(engine,old);});
  Object.assign(engine,{host:'127.0.0.1',port:server.address().port,backend:'llama'});
  const f=setup(t,()=>({content:JSON.stringify({tasks:[{...task,output:4096}]})}),{...takeoverOptions,level:'deep',context:131072,stream:true,
    runtime:{context:32000,output:8192,noProgress:1,progressRetries:0}});
  const run=await f.run();
  assert.equal(run.status,'done',JSON.stringify(run.errors));
  assert.deepEqual(bodies.slice(0,3).map(b=>b.max_tokens),[4096,4096,8192]);
  assert.ok(bodies[0].reasoning_budget_tokens>0);
  assert.equal(bodies[1].reasoning_budget_tokens,0);
  assert.equal(bodies[2].reasoning_budget_tokens,0);
  assert.equal(bodies[2].chat_template_kwargs.enable_thinking,false);
  const rounds=f.store.getOrchestration(f.convId).tasks[0].progressDiagnostics;
  assert.deepEqual(rounds.slice(0,3).map(r=>r.cause),['reasoning-limit','generation-budget','progress']);
  const trace=rounds[1].request;
  assert.equal(trace.capacity,131072);
  assert.equal(trace.input,32000);
  assert.equal(trace.completion,4096);
  assert.equal(trace.toolDiagnostic.bytes,14772);
  assert.equal(trace.toolDiagnostic.finish,'length');
  assert.equal(trace.toolDiagnostic.json,'unexpected-end');
  assert.equal(trace.toolDiagnostic.reasoningBytes,0);
  assert.equal(rounds[1].stagnant,0);
  assert.equal(rounds[2].request.budgetRetry.mode,'grow');
  assert.equal(f.requests.length,0);
  assert.equal(run.tasks[0].attempts,1);
  assert.equal(fs.readFileSync(path.join(f.root,'source.txt'),'utf8'),'input = 42');
  assert.equal(fs.readFileSync(path.join(f.root,'result.txt'),'utf8'),content);
});

test('проектный потолок не превышается, лимит ответа не является ошибкой аргументов',async t=>{
  const f=setup(t,({stage,opts})=>{
    if(!stage) return plan;
    assert.ok(opts.maxTokens<=4096);
    return {finishReason:'incomplete-tool-call',toolDiagnostic:{finish:'length',maxTokens:opts.maxTokens,json:'unexpected-end'},
      argumentFault:{origin:'SSE',reason:'invalid-object'}};
  },{...takeoverOptions,level:'deep',runtime:{output:4096}});
  const run=await f.run();
  assert.equal(run.status,'blocked');
  assert.equal(f.requests.length,0);
  assert.equal(run.tasks[0].diagnostic.code,'LLM_GENERATION_BUDGET');
  assert.deepEqual(run.tasks[0].progressDiagnostics.map(r=>r.cause),['generation-budget','generation-budget']);
  assert.equal(run.tasks[0].progressDiagnostics.at(-1).request.budgetRetry.mode,'split');
  assert.ok(!fs.existsSync(path.join(f.root,'result.txt')));
});

test('жёсткий потолок, SSE, 18 частей исходного кода до единственной проверенной записи',async t=>{
  const pieces=Array.from({length:18},(_,i)=>'// verified '+i+'\nconst row'+i+' = ['+
    Array.from({length:500},(_,j)=>(i*31+j)%1000).join(',')+'];\n');
  const f=setup(t,()=>plan,{...takeoverOptions,stream:true,level:'deep',context:131072,
    runtime:{context:32000,output:4096,noProgress:1,progressRetries:0,steps:24}});
  const file=path.join(f.root,'result.txt');
  fs.writeFileSync(file,'original');
  const frames=[];
  const server=require('node:http').createServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req) chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks));
    const n=frames.length;
    if (req.url!=="/v1/chat/completions") {res.writeHead(404);res.end();return;}
    frames.push({max:body.max_tokens,names:body.tools.map(s=>s.function.name),before:fs.readFileSync(file,'utf8')});
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const frame=(delta,finish_reason,usage)=>res.write('data: '+JSON.stringify({choices:[{delta,finish_reason}],usage})+'\n\n');
    if(n<=pieces.length) {
      const args=n ? JSON.stringify({index:n,total:pieces.length,part:pieces[n-1],
        ...(n===1 && {field:'content',base:{path:'result.txt'}})}) :
        JSON.stringify({path:'result.txt',content:pieces.join('')}).slice(0,8000);
      frame({tool_calls:[{id:'p'+n,index:0,function:{name:n?'runtime_part':'fs.write',arguments:args.slice(0,300)}}]});
      frame({tool_calls:[{index:0,function:{arguments:args.slice(300)}}]},n?'tool_calls':'length',
        {completion_tokens:n?1700:4096,total_tokens:n?5700:8192});
    } else frame({content:'Готово'},'stop');
    res.end('data: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  await require('node:events').once(server,'listening');
  const engine=require('../core/config').getConfig().engine,old={...engine};
  t.after(()=>{server.close();Object.assign(engine,old);});
  Object.assign(engine,{host:'127.0.0.1',port:server.address().port,backend:'llama'});
  const run=await f.run();
  assert.equal(run.status,'done',JSON.stringify(run.errors));
  assert.equal(frames.length,pieces.length+2);
  assert.ok(frames.every(frame=>frame.max<=4096));
  assert.ok(frames.slice(1,-1).every(frame=>frame.names.join()==='runtime_part' && frame.before==='original'));
  assert.equal(fs.readFileSync(file,'utf8'),pieces.join(''));
  new (require('node:vm').Script)(fs.readFileSync(file,'utf8'));
  const saved=f.store.getOrchestration(f.convId).tasks[0];
  assert.equal(saved.progressDiagnostics.flatMap(r=>r.tools).filter(t=>t.name==='fs.write').length,1);
  assert.equal(saved.progressDiagnostics[1].request.caps.project,4096);
  assert.equal(saved.progressDiagnostics[2].request.budgetRetry.part,2);
  assert.equal(f.requests.length,0);
});

test('пропуск части не изменяет существующий файл и не запускает исполнителя',async t=>{
  const f=setup(t,({stage,n})=>!stage ? plan : n===1 ?
    {finishReason:'incomplete-tool-call',toolDiagnostic:{tool:'fs.write',finish:'length',maxTokens:4096}} :
    {finishReason:'tool_calls',toolCalls:[{id:'part'+n,name:'runtime_part',arguments:n===2 ?
      {index:1,total:3,base:{path:'result.txt'},field:'content',part:'verified'} :
      {index:3,total:3,part:'end'}}]},{...takeoverOptions,policy:{enabled:false},level:'deep',runtime:{output:4096}});
  const file=path.join(f.root,'result.txt');
  fs.writeFileSync(file,'original');
  const run=await f.run();
  assert.equal(run.status,'blocked');
  assert.equal(fs.readFileSync(file,'utf8'),'original');
  assert.equal(run.tasks[0].progressDiagnostics.flatMap(r=>r.tools).length,0);
  assert.equal(f.requests.length,0);
});

test('обрыв, уход к обследованию, совет, отклонённая правка и внешнее исполнение через единый журнал', async t=>{
  const bodies=[];
  const server=require('node:http').createServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req) chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks));
    const n=bodies.push(body);
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const frame=(delta,finish_reason,usage)=>res.write('data: '+JSON.stringify({choices:[{delta,finish_reason}],usage})+'\n\n');
    const name=n===1?'fs.write':n===2?'fs.list':'fs.read';
    const args=n===1?'{"path":"result.txt","content":"'+require('node:crypto').randomBytes(11055).toString('base64'):JSON.stringify({path:n===2?'.':'source.txt'});
    frame({tool_calls:[{index:0,id:'call'+n,function:{name,arguments:args.slice(0,8)}}]});
    frame({tool_calls:[{index:0,function:{arguments:args.slice(8)}}]},n===1?'length':'tool_calls',
      {completion_tokens:n===1?4096:20,total_tokens:n===1?8200:3500});
    res.end('data: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  await require('node:events').once(server,'listening');
  const engine=require('../core/config').getConfig().engine,old={...engine};
  t.after(()=>{server.close();Object.assign(engine,old);});
  Object.assign(engine,{host:'127.0.0.1',port:server.address().port,backend:'llama'});
  let attempt=0;
  const f=setup(t,()=>plan,{...takeoverOptions,level:'deep',context:131072,stream:true,restart:true,
    runtime:{context:32000,output:16384,tokenBudget:3000000,noProgress:1,progressRetries:0},external:()=>response(attempt++ ? repair : {name:'fs.write',arguments:{}})});
  const run=await f.run();
  assert.equal(run.status,'done',JSON.stringify([run.errors,run.escalationDecisions]));
  assert.deepEqual(bodies.map(b=>b.max_tokens),[4096,8192,8192]);
  assert.ok(bodies.slice(1).every(b=>b.reasoning_budget_tokens===0 && !b.chat_template_kwargs.enable_thinking &&
    b.tools.map(s=>s.function.name).join()==='fs.write'));
  assert.ok(bodies[2].messages.some(m=>m.content?.includes('проверь структуру входа')));
  assert.deepEqual(run.consultations.map(e=>e.level),['advice','repair','execute']);
  const saved=f.store.getOrchestration(f.convId).tasks[0];
  assert.deepEqual(saved.actions.map(a=>[a.name,a.state]),[['delegate.ask','completed'],['delegate.ask','completed'],['delegate.ask','completed'],['fs.write','completed']]);
  assert.equal(saved.progressDiagnostics[1].request.wire.maxTokens,8192);
  assert.equal(saved.progressDiagnostics[1].request.useful,8192);
  assert.equal(saved.progressDiagnostics[1].request.caps.project,16384);
  assert.equal(saved.pendingGeneration,undefined);
  assert.equal(fs.readFileSync(path.join(f.root,'result.txt'),'utf8'),'verified');
});

test('продолжение из SQLite после старой отсечки сохраняет лимит и фокус, без повторного обследования',async t=>{
  const calls=[];
  let blocked=true;
  const f=setup(t,({stage,opts})=>{
    if(!stage) return plan;
    if(blocked) return {finishReason:'incomplete-tool-call',toolDiagnostic:{tool:'fs.write',finish:'length',maxTokens:4096}};
    calls.push(opts);
    return calls.length===1 ? write('verified') : {content:'Готово'};
  },{...takeoverOptions,policy:{enabled:false},level:'deep',context:131072,runtime:{context:32000,output:4096}});
  const old=await f.run();
  assert.equal(old.status,'blocked');
  const stage=old.tasks[0];
  delete stage.pendingGeneration;
  stage.progressStop={cause:'repeated',stagnant:4};
  stage.progressDiagnostics=stage.progressDiagnostics.slice(0,1);
  stage.progressDiagnostics.push({cause:'repeated',stagnant:4,tools:[{name:'fs.read'}],fresh:[],repeated:['read']});
  blocked=false;
  const next=f.reopen(old);
  next.setProgressLimits(f.convId,{output:16384});
  next.modify(f.convId,stage.id,'retry');
  const run=await next.resume(f.convId);
  assert.equal(run.status,'done',JSON.stringify(run.errors));
  assert.equal(run.config.output,16384);
  assert.equal(calls[0].maxTokens,8192);
  assert.equal(calls[0].thinking,'off');
  assert.deepEqual(calls[0].tools.map(s=>s.function.name),['fs.write']);
  assert.equal(run.tasks[0].progressStop,undefined);
  assert.equal(run.id,old.id);
  assert.equal(f.requests.length,0);
});

test('после обрыва и неудачного разбиения показана причина запрета внешнего исполнения',async t=>{
  const f=setup(t,({stage,opts})=>!stage ? plan : {
    finishReason:'incomplete-tool-call',toolDiagnostic:{finish:'length',tool:opts.budgetRetry?.part?'runtime_part':'fs.write',
      maxTokens:opts.maxTokens,completionTokens:opts.maxTokens,json:'unexpected-end'}},
    {...takeoverOptions,takeover:false,level:'deep',runtime:{output:16384}});
  const run=await f.run();
  assert.equal(run.status,'blocked');
  assert.equal(run.tasks[0].diagnostic.code,'LLM_GENERATION_BUDGET');
  assert.match(run.tasks[0].escalationStop,/Нет проектного согласия/);
  assert.equal(f.requests.length,1);
  assert.equal(run.tasks[0].actions.filter(a=>a.name!=='delegate.ask').length,0);
  assert.ok(!fs.existsSync(path.join(f.root,'result.txt')));
});

test('этап с APPROVAL_REQUIRED может выбрать разрешённую альтернативу без повторного отказа',async t=>{
  const f=setup(t,({stage,opts,n})=>{
    if(!stage) return plan;
    if(n===1) return {toolCalls:[{id:'one',name:'fs.read',arguments:{path:'source.txt'}}]};
    if(n===2) {
      assert.ok(!opts.tools.some(s=>s.function.name==='fs.read'));
      return write('verified');
    }
    return {content:'Готово'};
  },{...takeoverOptions,readMode:'confirm',runtime:{noProgress:1,progressRetries:0}});
  const run=await f.run();
  assert.equal(run.status,'done',JSON.stringify(run.errors));
  assert.equal(run.tasks[0].progressDiagnostics[0].cause,'permission');
  assert.equal(run.tasks[0].progressDiagnostics[0].stagnant,0);
  assert.equal(f.requests.length,0);
});

test('планировщик после отсечки увеличивает лимит без ложного INVALID_PLAN и консультации', async t=>{
  const limits=[];
  const f=setup(t,({stage,n,opts})=>{
    if (stage) return n===1 ? write('verified') : {content:'Готово'};
    limits.push(opts.maxTokens);
    return limits.length===1 ? {content:'{"tasks":[{',finishReason:'length'} : plan;
  },{...takeoverOptions,runtime:{maxTasks:5,output:8192}});
  const run=await f.run();
  assert.equal(run.status,'done',JSON.stringify(run.errors));
  assert.deepEqual(limits,[2300,4600]);
  assert.equal(f.requests.length,0);
});

test('повторный обрыв рассуждений → разрешённая помощь → подтверждённая запись',async t=>{
  const f=setup(t,({stage,n,advice})=>!stage ? plan : n===3 && advice ? write('verified') :
    n<=2 ? {finishReason:'reasoning-limit'} : {content:'Готово'},
    {...takeoverOptions,level:'deep'});
  const run=await f.run();
  assert.equal(run.status,'done',JSON.stringify(run.errors));
  assert.equal(f.requests.length,1);
  assert.equal(fs.readFileSync(path.join(f.root,'result.txt'),'utf8'),'verified');
});
