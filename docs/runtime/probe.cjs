// Запуск из чистой копии исходников с установленными зависимостями. Node 24.
const fs=require('node:fs'),path=require('node:path'),Module=require('node:module');
const load=Module.createRequire(path.resolve('package.json'));
const file=load.resolve('./main/project-orchestration');
const m=new Module(file,module);
m.filename=file;m.paths=Module._nodeModulePaths(path.dirname(file));
m._compile(fs.readFileSync(file,'utf8')+'\nmodule.exports.auditTools=toolSet;',file);
const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'la-probe-'));
const p=load('./core/workspace-permissions').createWorkspacePermissions(path.join(dir,'permissions.json'));
const id=load('./main/project-binding').newProject(p,1,dir);
const {buildTools}=load('./core/tools'), {validateArgs,createRegistry}=load('./core/tools/registry');
const cfg=load('./core/config').getConfig(),globalTools=buildTools(cfg);
const signal=new AbortController().signal;
const modes={};
const record=(k,r)=>modes[k]=Object.fromEntries(r.openai().map(x=>[x.function.name,x.function]));
function stage(k,goal,extra={}){
 const run={convId:1,id:'audit',root:p.scope(id).root,workspaceId:id,config:{testCommand:''},goal};
 const task={id:'a',title:'Этап',goal,files:['a.md'],artifacts:['a.md'],criteria:[{type:'changed',path:'a.md'}],dependencies:[],contracts:[],...extra};
 record(k,m.exports.auditTools(run,task,signal,()=>{},p,new Map(),{},6000,true));
}
record('G',globalTools);
stage('P','Изучи источник');
p.set(id,{read:true,list:true,create:true,edit:true,terminal:true,git:true,share:true});
stage('H','Изучи источник');
p.setTerminalPolicy(id,'autonomous','sha256:'+'a'.repeat(64),true);
const scoped=buildTools(cfg,{scope:p.scope(id),canShare:()=>p.canShare(1)});
if(p.canShare(1))scoped.addMany(globalTools.list().filter(t=>t.name.startsWith('browser.')));
scoped.addMany(load('./core/tools/task-data').createTaskData({store:{},convId:1,owner:id,check(){}}).tools);
record('C',scoped);
stage('D','Изучи сайт',{discovery:true});
stage('S','Изучи источник');
stage('W','Изучи сайт');
stage('K','Собери программу',{files:['src/a.kt'],artifacts:['src/a.kt'],criteria:[{type:'changed',path:'src/a.kt'}]});
stage('R','Изучи сайт',{files:['a.xlsx','a.json'],artifacts:['a.xlsx','a.json'],criteria:[{type:'records',path:'a.json'}]});
stage('A','Создай Android приложение',{files:['build.gradle'],artifacts:['build.gradle'],criteria:[{type:'changed',path:'build.gradle'}]});
record('T',load('./telegram/remote-tools').remoteTools({permissions:{stats:true,web:true,reader:true,files:true},owner:'fixture',state:{}}));
const settings={role:'coordinator',autoDelegate:true,workers:[{id:'sample',kinds:['review']}],providers:[{id:'sample'}]};
const delegation=load('./core/provider-delegation').createDelegation({file:':memory:',settings:()=>settings});
record('E',createRegistry().addMany([...delegation.turn('fixture',signal).tools,load('./core/model-network').delegationTool(settings,signal)]));
const keys=Object.keys(modes),names=[...new Set(Object.values(modes).flatMap(Object.keys))].sort();
const rows=names.map(n=>{
 const schemas=[];const cells=keys.map(k=>{
 const f=modes[k][n];if(!f)return '–';
 const s=JSON.stringify(f.parameters);if(!schemas.includes(s))schemas.push(s);return schemas.indexOf(s)+1;
 });
 return [n,...cells,schemas.map(s=>JSON.parse(s).required?.join(', ')||'·').join(' / ')];
});
const counts=Object.values(modes).map(v=>Object.keys(v).length);
const tests=[{k:'b',a:[1]},{k:'a',a:['x']},{k:'a',a:[1],x:1},{k:'a',a:1}].map(args=>({args,error:validateArgs({type:'object',additionalProperties:false,properties:{k:{type:'string',enum:['a']},a:{type:'array',items:{type:'integer'}}}},args)}));
const base=path.join(__dirname,process.argv[2]||'branch');
fs.writeFileSync(base+'.json',JSON.stringify({modes,tests},null,2));
fs.writeFileSync(base+'.md',fs.readFileSync(path.join(__dirname,'legend.md'),'utf8')+'\n'+[['Инструмент',...keys,'Обязательные поля'],keys.concat('','').map(()=>'---'),['Всего '+names.length,...counts,''],...rows].map(r=>'| '+r.join(' | ')+' |').join('\n')+'\n');
console.log(counts,names.length,rows.filter(r=>r.includes(2)).map(r=>r[0]),tests);
console.log('W-S',Object.keys(modes.W).filter(n=>!modes.S[n]),'K',Object.keys(modes.K));
const checks={};
const {progressSnapshot}=load('./core/task-progress');
const run={status:'blocked',tasks:Array.from({length:5},(_,i)=>({id:String(i),artifacts:['x'],criteria:[{type:'changed'}],status:i?'pending':'blocked',verifiedChecks:i?[]:[0]}))};
const {percent,completed,total}=progressSnapshot(run);
checks.progress={percent,completed,total};
const {prepare}=load('./core/ollama-structured-tools');
const offered=Object.values({...modes.C,...modes.E}).sort((x,y)=>x.name<y.name?-1:1).map(fn=>({type:'function',function:fn}));
const {available}=prepare([],offered);
checks.structured={sent:offered.length,visible:available.length,missing:offered.filter(x=>!available.some(a=>a.name===x.function.name)).map(x=>x.function.name)};
if(fs.existsSync(path.resolve('core/tools/dev-requests.js'))){
 const {request}=load('./core/tools/dev-requests');
 checks.requests=[{cmd:'pwd; ls'},{executable:'pwd',args:[]},{executable:'pwd',args:[1]},{executable:'unlisted',args:[]}].map(args=>{
 const v=request('terminal.run',args,p.scope(id),()=>false);
 return {args,result:v.ok?'accepted':v.code};
 });
}
fs.writeFileSync(base+'-checks.json',JSON.stringify(checks,null,2));
console.log(JSON.stringify(checks));
