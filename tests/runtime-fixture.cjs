'use strict';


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
        if ((opts.tools || options.streamPlanner) && options.stream) return require('../core/llm').chatStream(messages,opts);
        return respond({opts,messages,advice,stage:!!opts.tools,n:local.filter(x=>x.stage).length,permissions,workspaceId});
      }}});
  let engine = open();
  return {requests,local,workspace,reopen(snapshot) {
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

module.exports={setup,task,plan,write,granted,config};
