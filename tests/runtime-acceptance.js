'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {serve,call}=require('./model-server.cjs');
const {setup,plan,task}=require('./runtime-fixture.cjs');
const llm=require('../core/llm');
const gen=require('../core/generation');
const {createRegistry}=require('../core/tools/registry');
const {createFsTools}=require('../core/tools/fs');
const {createAgent}=require('../core/agent');
const write=(content='verified')=>call('fs.write',{path:'result.txt',content});
const done={text:'Применено'};
const read=call('fs.read',{path:'source.txt'});
const takeover={takeover:true,native:true,max:6,policy:{mode:'execute',budget:5,tokenLimit:90000}};
function scenario(name,fn) {
  test(name,async t=>{
    const start=performance.now(),events=[];
    const stats={name,retries:0,external:0};
    t.after(()=>{
      stats.requests=events.length+stats.external;
      stats.ms=Math.round(performance.now()-start);
      if(process.env.LOKALAI_METRICS) fs.appendFileSync(process.env.LOKALAI_METRICS,JSON.stringify(stats)+'\n');
    });
    try {
      await fn(t,stats,async respond=>serve(t,(b,n)=>{events.push(b);return respond(b,n);}));
      stats.verified=true;
    } catch(e) {stats.verified=false;stats.stop=e.code||e.name;throw e;}
  });
}
async function direct(t,stats,server,steps,options={}) {
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(require('node:os').tmpdir(),'agent-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.writeFileSync(path.join(root,'result.txt'),'original');
  const registry=createRegistry({closed:true}).addMany(createFsTools({sandboxRoot:root}));
  const wire=await server((b,n)=>steps[n-1]||done);
  const agent=createAgent({tools:registry,generation:{...gen.defaults,budget:65536,input:32000,output:4096,adaptiveCeiling:4096},
    llm:{chatComplete:llm.chatStream},...options});
  const result=await agent.run({prompt:'Сохрани проверенные данные в result.txt'});
  stats.retries=result.retries;
  stats.status=result.reason;
  stats.writes=result.steps.filter(e=>e.kind==='tool'&&e.name==='fs.write'&&e.ok).length;
  return {root,wire,result,content:fs.readFileSync(path.join(root,'result.txt'),'utf8')};
}
for(const cut of [2,3,4]){
  scenario(cut===4?'socket':'parts-'+cut,async(t,s,server)=>{
    const part=i=>call('runtime_part',{index:i,total:3,...(i===1&&{field:'content',base:{path:'result.txt'}}),part:'part'+i});
    const steps=[call('fs.write','{"path":"res','length'),part(1),part(2),part(3)];
    const index=Math.min(cut,3);
    steps.splice(index,0,{...part(index),cut:cut!==4,disconnect:cut===4});
    const {content,wire,result}=await direct(t,s,server,steps);
    assert.equal(content,'part1part2part3',result.error);
    assert.equal(result.ok,true);
    assert.equal(s.writes,1);
    const indexes=wire.requests.slice(1,-1).map(b=>b.tools[0].function.parameters.properties.index.const);
    assert.deepEqual(indexes,steps.slice(1).map(r=>r.args.index));
  });
}
scenario('late-call',async(t,s,server)=>{
  const {content}=await direct(t,s,server,[{...write('unexpected'),late:true},write()]);
  assert.equal(content,'verified');
  assert.equal(s.writes,1);
});
scenario('broken-arguments',async(t,s,server)=>{
  const {content,result}=await direct(t,s,server,[{...write(),cut:true},call('fs.write','{"path":'),write()]);
  assert.equal(content,'verified');
  assert.ok(result.ok);
  assert.equal(s.writes,1);
});
scenario('compression',async(t,s,server)=>{
  const original=Array.from({length:1300},(_,i)=>'const item'+i+'='+i+';').join('\n');
  const {root,wire,result}=await direct(t,s,server,[write(original),call('fs.read',{path:'result.txt'}),
    call('fs.edit',{path:'result.txt',before:'item903=903',after:'item903=904'})],
    {compression:{budgetTokens:1800,keepRecent:1,summaryTokens:256,summarizer:async()=> 'Записан result.txt'}});
  assert.equal(result.ok,true,result.error);
  assert.equal(fs.readFileSync(path.join(root,'result.txt'),'utf8'),original.replace('item903=903','item903=904'));
  assert.ok(result.compression.did);
  assert.ok(wire.requests.at(-1).messages.some(m=>m.content?.includes('Сохрани проверенные данные')));
});
async function project(t,s,server,respond,options={}){
  let stage=0;
  const wire=await server(b=>!b.tools ? {text:plan.content}:respond(++stage,b));
  const f=setup(t,()=>assert.fail('expected HTTP'),{stream:true,streamPlanner:true,restart:true,
    policy:{enabled:false},runtime:{steps:14,noProgress:2,attempts:1},...options});
  const run=await f.run();
  const saved=f.store.getOrchestration(f.convId);
  s.external=f.requests.length;
  s.status=run.status;
  s.retries=require('../core/task-progress').progressSnapshot(saved).retries;
  s.consultations=run.consultations?.filter(e=>e.sent && e.level==='advice').length||0;
  s.writes=saved.tasks[0]?.actions?.filter(a=>a.name==='fs.write'&&a.state==='completed').length||0;
  assert.equal(saved.id,run.id);
  assert.equal(fs.readFileSync(path.join(f.root,'source.txt'),'utf8'),'input = 42');
  assert.equal(run.status,'done',JSON.stringify(run.errors));
  assert.equal(fs.readFileSync(path.join(f.root,'result.txt'),'utf8'),'verified');
  assert.equal(s.writes,1);
  return {run,wire,f};
}
scenario('probes',async(t,s,server)=>{
  const {run}=await project(t,s,server,(n,b)=>!b.tools.some(tool=>tool.function.name==='fs.read')?write():n<5?read:done);
  assert.ok(run.tasks[0].progressDiagnostics.some(r=>r.recovery));
});
scenario('reasoning',async(t,s,server)=>{
  const {wire}=await project(t,s,server,n=>n===1?{...write(),thoughts:300}:n===2?write():done,
    {level:'deep'});
  assert.equal(wire.requests[2].reasoning_budget_tokens,0);
});
scenario('permission',async(t,s,server)=>{
  const {run}=await project(t,s,server,n=>n===1?call('fs.read',{path:'../private.txt'}):n===2?write():done);
  assert.ok(run.tasks[0].progressDiagnostics.flatMap(r=>r.tools).some(x=>x.code==='PROJECT_SCOPE'));
});
scenario('offline',async(t,s,server)=>{
  const {run}=await project(t,s,server,n=>n<3?call('fs.write',{path:'result.txt'}):n===3?write():done,
    {...takeover,offline:true});
  assert.ok(run.consultations.some(e=>e.failed));
});
scenario('semantic',async(t,s,server)=>{
  const {run}=await project(t,s,server,n=>({text:'Проверяю',reasoning:n%2?'Переменная window исчезла при смене вкладки, нужно заново собрать результаты.':'После навигации контекст страницы уничтожен, JavaScript variable missing, возможно повторить сбор.'}),
    {...takeover,runtime:{steps:14,noProgress:3,attempts:1},external:()=>({content:JSON.stringify({name:'fs.write',arguments:write().args}),finishReason:'stop'})});
  assert.ok(run.tasks[0].strategyRecovery);
  assert.ok(run.consultations.some(e=>e.level==='execute'&&e.result?.ok));
});
scenario('false-success',async(t,s,server)=>{
  const {result,content}=await direct(t,s,server,[call('fs.write',{path:'result.txt'}),done]);
  assert.equal(content,'original');
  assert.equal(result.ok,false);
});
scenario('correct-after-claim',async(t,s,server)=>{
  const {result,content}=await direct(t,s,server,[call('fs.write',{path:'result.txt'}),done,write()]);
  assert.equal(content,'verified');
  assert.equal(result.ok,true);
  assert.equal(s.writes,1);
});
scenario('intent-plan',async(t,s,server)=>{
  const signal=new AbortController().signal;
  const policy=require('../core/orchestrator').settings({mode:'autonomous'});
  const replies=[
    {text:JSON.stringify({kind:'multi-step',goal:'Обработай данные',requirements:['Сохрани источник',42],criteria:['Проверь результат']})},
    {text:JSON.stringify({requirements:['Удалено','Создай отчёт']})},
    {text:JSON.stringify({tasks:[{...task,criteria:[]}]})},
    {text:JSON.stringify({field:'tasks[0].criteria',value:task.criteria})},write(),done];
  const wire=await server((_,i)=>replies[i-1]);
  const f=setup(t,()=>assert.fail(),{stream:true,streamPlanner:true,policy:{enabled:false}});
  const args={signal,convId:f.convId,workspaceId:f.workspaceId,policy,original:'Обработай данные',answers:[],context:{},mode:'auto'};
  const {spec,recovery}=await f.engine.compileIntent({...args,generate:msgs=>llm.chatStream(msgs,{signal,maxTokens:2048})});
  assert.deepEqual(spec.requirements,['Сохрани источник','Создай отчёт']);
  f.store.saveIntent(f.convId,{submitted:true,workspaceId:f.workspaceId,recovery});
  const run=await f.engine.start({...args,config:policy,goal:spec.goal,root:f.root,providers:[],submissionId:recovery.id});
  s.retries=2;
  assert.ok(wire.requests[3].messages.at(-1).content.includes('tasks[0].criteria'));
  assert.ok(run.tasks.length,JSON.stringify(run.errors));
  const finished=await f.engine.resume(f.convId);
  s.status=finished.status;
  assert.equal(finished.status,'done');
  assert.equal(fs.readFileSync(path.join(f.root,'result.txt'),'utf8'),'verified');
});
for(const partial of [false,true]) scenario(partial?'partial-advisor':'takeover',async(t,s,server)=>{
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'model-tls-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const key=path.join(dir,'key'),cert=path.join(dir,'cert');
  require('node:child_process').execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1',
    '-subj','/CN=Test','-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert],{stdio:'ignore'});
  const ca=fs.readFileSync(cert);
  const remote=await serve(t,(b,n)=>{
    assert.ok(!JSON.stringify(b).includes('HIDDEN'));
    if(n===1)return {text:'Проверь аргументы'};
    const tool=b.tools.find(x=>x.function.description.includes('артефакт'))||b.tools[0];
    if(partial && n===2)return call(tool.function.name,'{"path":','length');
    return call(tool.function.name,n===2?{}:write().args);
  },{cert:ca,key:fs.readFileSync(key)});
  const {run}=await project(t,s,server,n=>n<=3?call('fs.write',{path:'result.txt'}):done,
    {...takeover,target:{url:remote.url,ca}});
  assert.deepEqual(run.consultations.map(e=>e.level),['advice','repair','execute']);
  assert.ok(run.consultations.at(-1).result.ok);
});
scenario('handback-read',async(t,s,server)=>{
  const owner={};
  const action=require('../core/action-journal').actionJournal({owner,save(){}});
  const first=action.begin('fs.write',{path:'result.txt',content:'original'},'remote');
  action.finish(first,{ok:true,code:'OK'});
  const {content}=await direct(t,s,server,[call('fs.read',{path:'result.txt'}),write('original')],
    {actions:{owner:structuredClone(owner),save(){}}});
  assert.equal(content,'original');
  assert.equal(s.writes,0,'verification must not authorize replay');
});
scenario('small-file',async(t,s,server)=>{
  const {content,result,wire}=await direct(t,s,server,[write('Проверено'),call('fs.read',{path:'result.txt'})]);
  assert.ok(result.ok);
  assert.equal(content,'Проверено');
  assert.equal(JSON.parse(wire.requests[2].messages.at(-1).content).result.content,content);
});
scenario('repair-existing',async(t,s,server)=>{
  const {root,content,result}=await direct(t,s,server,[call('fs.read',{path:'result.txt'}),
    call('fs.edit',{path:'result.txt',before:'original',after:'verified'})]);
  assert.ok(result.ok);
  assert.equal(content,'verified');
  assert.equal(s.writes,0);
  assert.equal(fs.readdirSync(root).length,1);
});
scenario('no-docker',async(t,s,server)=>{
  // Only the Docker CLI discovery boundary is simulated.
  const key=require.resolve('../core/tools/dev-sandbox');
  const original=require.cache[key];
  t.mock.method(require('../core/tools/safe-terminal'),'dockerExecutable',()=>null);
  delete require.cache[key];
  t.after(()=>{if(original)require.cache[key]=original;else delete require.cache[key];});
  const f=setup(t,()=>assert.fail(),{stream:true,streamPlanner:true,policy:{enabled:false}});
  f.permissions.set(f.workspaceId,{...require('./runtime-fixture.cjs').granted,terminal:true});
  f.permissions.setTerminalPolicy(f.workspaceId,'autonomous','sha256:'+'1'.repeat(64),false);
  const scope=f.permissions.scope(f.workspaceId);
  const registry=createRegistry().addMany([...createFsTools({sandboxRoot:f.root}),
    ...require('../core/tools/terminal').createTerminalTools({sandboxRoot:f.root,scope})]);
  const wire=await server((_,i)=>i===1?call('terminal.run',{executable:'node',args:['--version']}):i===2?write():done);
  const tools=f.workspace.turn(f.convId).tools(registry,new AbortController().signal,scope,true,true,true);
  const result=await createAgent({tools,generation:gen.resolve({},'standard',65536),
    llm:{chatComplete:llm.chatStream}}).run({prompt:'Проверь среду. При отсутствии изоляции запиши результат проверки.'});
  const reply=JSON.parse(wire.requests[1].messages.at(-1).content);
  assert.equal(reply.code,'DOCKER_UNAVAILABLE',JSON.stringify(reply));
  assert.equal(fs.readFileSync(path.join(f.root,'result.txt'),'utf8'),'verified');
  assert.ok(result.ok);
  s.status='alternative';
});

if (process.env.LOKALAI_WEB_ACCEPTANCE) require('./runtime-web.cjs')(scenario);
