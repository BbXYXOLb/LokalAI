'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {EventEmitter}=require('node:events');
const {open}=require('../state');
const {createStore}=require('../../core/db');
const {service}=require('../service');
const {sleep,gate}=require('../gate');
const {publicIPv4,publicUrl,resolvePublic,fetchPublic,publicWeb}=require('../public-web');
const {remoteTools}=require('../remote-tools');
const {render}=require('../reader');
const artifacts=require('../artifacts');
const {MAX,classify,save}=require('../files');
const {limits,policy,validHistory,fit,estimate}=require('../performance');
const {createAgent}=require('../../core/agent');
const owner='123456789',other='987654321';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1sAAAAASUVORK5CYII=','base64');
const ddg='<a class="result__a" href="https://example.org/article">Example article</a><a class="result__snippet">snippet</a>';
const html='<html><head><title>Public title</title></head><body><script>EVIL_SCRIPT</script><p>Public facts</p><a href="/next">Next page</a><a href="http://127.0.0.1/private">Secret</a></body></html>';
function response(url,body=html){return {url,status:200,type:'text/html',html:body};}
function temp(t){const d=fs.mkdtempSync(path.join(os.tmpdir(),'lokalai-tg-upgrade-'));t.after(async()=>{for(let i=0;i<20;i++){try{fs.rmSync(d,{recursive:true,force:true});return;}catch(e){if(!['EPERM','EBUSY'].includes(e.code))throw e;await sleep(100);}}});return d;}
async function until(fn,ms=5000){const end=Date.now()+ms;while(Date.now()<end){const x=fn();if(x)return x;await sleep(10);}throw Error('condition timed out');}
function fixture(t,options={}){
 const d=fs.mkdtempSync(path.join(os.tmpdir(),'lokalai-tg-upgrade-'));let state,store,svc,ctrl,uid=0,closed=false;
 const sent=[],docs=[],edits=[],outbound=[];
 const api={text:async(chat,text,markup,plain)=>{sent.push({chat,text,markup,plain});return {message_id:sent.length};},editText:async(chat,id,text)=>{edits.push({chat,id,text});},document:async(chat,bytes,name,photo)=>docs.push({chat,bytes:Buffer.from(bytes),name,photo}),call:async()=>true,download:async()=>Buffer.from('upload')};
 function start(override={}){state=open(path.join(d,'state.sqlite'));store=createStore(path.join(d,'lokalai.sqlite'));ctrl=new AbortController();closed=false;svc=service({api,state,store,owner,bot:'mock',llm:{chatComplete:async()=>({content:'ok'})},monitor:{snapshot:async()=>({engine:{modelLoaded:true},gpu:{}})},signal:ctrl.signal,lock:(fn,o)=>gate(fn,{...o,file:path.join(d,'lock.sqlite')}),transport:async(url)=>{outbound.push(url);return response(url,url.includes('duckduckgo')?ddg:html);},...options,...override});}
 async function close(){if(closed)return;closed=true;ctrl.abort();await svc.close();store.close();state.close();}
 start();t.after(async()=>{await close();for(let i=0;i<20;i++){try{fs.rmSync(d,{recursive:true,force:true});break;}catch(e){if(!['EPERM','EBUSY'].includes(e.code))throw e;await sleep(100);}}});
 const msg=(text,from=owner,type='private')=>svc.handle({update_id:++uid,message:{from:{id:Number(from),is_bot:false},chat:{id:Number(from),type},date:Math.floor(Date.now()/1000),text}});
 const cb=(data,from=owner,type='private')=>svc.handle({update_id:++uid,callback_query:{id:'cb'+uid,from:{id:Number(from),is_bot:false},message:{chat:{id:Number(from),type}},data}});
 const confirmation=async(start=0)=>until(()=>{const m=sent.slice(start).find(x=>x.markup?.inline_keyboard.flat().some(b=>b.callback_data.startsWith('confirm:')));return m&&{m,id:m.markup.inline_keyboard.flat().find(b=>b.callback_data.startsWith('confirm:')).callback_data};});
 return {d,sent,docs,edits,outbound,msg,cb,confirmation,get store(){return store;},get state(){return state;},get svc(){return svc;},jobs:()=>state.db.prepare('SELECT * FROM jobs ORDER BY id').all(),restart:async o=>{await close();start(o);}};
}

test('SSRF policy rejects local/encoded/private/IPv6/reserved URLs and mixed DNS answers',async()=>{
 for(const ip of ['0.0.0.0','10.1.2.3','100.64.1.1','127.1.2.3','169.254.169.254','172.31.0.1','192.168.1.1','192.0.2.1','192.88.99.1','198.18.0.1','198.51.100.1','203.0.113.1','224.1.1.1','255.255.255.255','::1','::ffff:127.0.0.1'])assert.equal(publicIPv4(ip),false,ip);
 for(const url of ['file:///C:/Windows','http://example.org','https://localhost','https://127.1','https://2130706433','https://0x7f000001','https://[::1]','https://foo.local','https://foo.internal','https://foo.home.arpa','https://user:pass@example.org','https://example.org:8443','https://api.telegram.org','https://example.org\\@localhost'])assert.throws(()=>publicUrl(url),undefined,url);
 assert.equal(publicIPv4('93.184.216.34'),true);assert.equal(publicUrl('https://example.org/a#b').href,'https://example.org/a');
 await assert.rejects(resolvePublic('example.org',{lookup:async()=>[{address:'93.184.216.34',family:4},{address:'10.0.0.2',family:4}]}));
 assert.equal(await resolvePublic('example.org',{lookup:async()=>[{address:'93.184.216.34',family:4}]}),'93.184.216.34');
});

test('HTTPS transport pins DNS, enforces TLS/GET/no cookies, rejects redirects and address mismatch',async()=>{
 let lookups=0,requests=0;const lookup=async()=>{lookups++;return [{address:'93.184.216.34',family:4}];};
 const mock=(status=200,ip='93.184.216.34',headers={'content-type':'text/plain'},body='hello')=>(url,opts,cb)=>{requests++;assert.equal(url.hostname,'example.org');assert.equal(opts.method,'GET');assert.equal(opts.agent,false);assert.equal(opts.rejectUnauthorized,true);assert.equal(opts.servername,'example.org');assert.equal(opts.headers.Cookie,undefined);assert.equal(opts.headers.Authorization,undefined);opts.lookup('example.org',{all:false},(e,address,family)=>{assert.ifError(e);assert.equal(address,'93.184.216.34');assert.equal(family,4);});const req=new EventEmitter();req.end=()=>{const res=new EventEmitter();res.statusCode=status;res.socket={remoteAddress:ip};res.headers=headers;res.destroy=e=>{if(e)res.emit('error',e);};cb(res);if(status===200&&ip==='93.184.216.34'&&headers['content-type']==='text/plain'&&!(Number(headers['content-length'])>2*1024*1024)){res.emit('data',Buffer.from(body));res.emit('end');}};return req;};
 assert.equal((await fetchPublic('https://example.org/',{lookup,request:mock()})).html,'hello');assert.equal(lookups,1);assert.equal(requests,1);
 await assert.rejects(fetchPublic('https://example.org/',{lookup,request:mock(302)}),/Редирект/);
 await assert.rejects(fetchPublic('https://example.org/',{lookup,request:mock(200,'127.0.0.1')}),/IP mismatch/);
 await assert.rejects(fetchPublic('https://example.org/',{lookup,request:mock(200,undefined,{'content-type':'application/octet-stream'})}));
 await assert.rejects(fetchPublic('https://example.org/',{lookup,request:mock(200,undefined,{'content-type':'text/plain','content-length':3000000})}));
});

test('public search/read require approval; parsers isolate HTML and filter unsafe links',async()=>{
 let calls=0;const requests=[];let allow=false;const web=publicWeb({approve:async(a,p)=>{requests.push([a,p]);return allow;},transport:async url=>{calls++;return response(url,url.includes('duckduckgo')?ddg:html);}});
 await assert.rejects(web.read('https://example.org/article'),/не подтверждён/);assert.equal(calls,0);allow=true;
 const results=await web.search('public facts');assert.equal(results[0].url,'https://example.org/article');assert.match(requests.at(-1)[1],/public%20facts/);
 const p=await web.read(results[0].url);assert.match(p.text,/Public facts/);assert.doesNotMatch(p.text,/EVIL_SCRIPT/);assert.deepEqual(p.links.map(l=>l.url),['https://example.org/next']);assert.equal(calls,2);
});

test('capability registry denies all escape paths; safe reader navigation and screenshot',async t=>{
 const state=open(path.join(temp(t),'state.sqlite'));try{
 const deny=remoteTools({state,owner});assert.deepEqual(deny.names(),[]);assert.equal((await deny.call('web.read',{url:'https://example.org'})).ok,false);
 const r=remoteTools({permissions:{web:true,reader:true,files:true,stats:true},state,owner,approve:async()=>true,transport:async url=>response(url),shot:async()=>png});
 for(const name of ['terminal.run','fs.read','fs.write','browser.goto','browser.eval','mcp.exec','config.set','constructor','__proto__'])assert.equal((await r.call(name,{path:'../../token.dpapi'})).ok,false,name);
 assert.equal((await r.call('web.read',{url:'https://example.org',headers:{Authorization:'secret'}})).ok,false);
 const p=await r.call('reader.open',{url:'https://example.org/article'});assert.equal(p.ok,true);assert.equal((await r.call('reader.follow',{index:1})).result.url,'https://example.org/next');assert.equal((await r.call('reader.back',{})).result.url,'https://example.org/article');assert.equal((await r.call('reader.scroll',{offset:3})).result.offset,3);
 const cap=await r.call('reader.capture',{});assert.equal(cap.ok,true);assert.equal(artifacts.get(state,owner,cap.result.id).kind,'png');assert.equal(artifacts.get(state,other,cap.result.id),undefined);
 const safe=render({url:'https://example.org',title:'<script>EVIL</script>',text:'<img src="file:///secret">'});assert.doesNotMatch(safe,/<script>|<img/);assert.match(safe,/&lt;script&gt;/);assert.match(safe,/default-src 'none'/);
 await r.close();
 }finally{state.close();}
});

test('virtual sandbox: names, type, owner, immutable idempotent documents and real ZIP DOCX',t=>{
 const state=open(path.join(temp(t),'state.sqlite'));try{
 const a=artifacts.create(state,owner,{name:'Отчёт',format:'docx',text:'Заголовок\n<macro> & данные'});const b=artifacts.create(state,owner,{name:'Отчёт',format:'docx',text:'Заголовок\n<macro> & данные'});assert.equal(a.id,b.id);const bytes=Buffer.from(artifacts.get(state,owner,a.id).bytes);assert.equal(bytes.readUInt32LE(0),0x04034b50);assert.equal(bytes.readUInt32LE(bytes.length-22),0x06054b50);assert.match(bytes.toString(),/word\/document.xml/);assert.match(bytes.toString(),/&lt;macro&gt; &amp;/);assert.doesNotMatch(bytes.toString(),/vbaProject|TargetMode="External"/);assert.equal(artifacts.get(state,other,a.id),undefined);
 for(const name of ['../secret','C:\\token','nul','file.exe','/etc'])assert.throws(()=>artifacts.create(state,owner,{name,format:'txt',text:'x'}));assert.throws(()=>artifacts.create(state,owner,{name:'x',format:'exe',text:'x'}));assert.throws(()=>artifacts.create(state,owner,{name:'x',format:'json',text:'{bad'}));assert.throws(()=>artifacts.create(state,owner,{name:'x',format:'txt',text:'x\0'}));
 const tx=artifacts.create(state,owner,{name:'notes',format:'txt',text:'hello world'});assert.equal(artifacts.read(state,owner,tx.id,6).text,'world');assert.throws(()=>artifacts.read(state,other,tx.id));assert.throws(()=>artifacts.read(state,owner,a.id));artifacts.remove(state,other,tx.id);assert.ok(artifacts.get(state,owner,tx.id));artifacts.remove(state,owner,tx.id);assert.equal(artifacts.get(state,owner,tx.id),undefined);
 }finally{state.close();}
});

test('10 MiB bounded upload retains valid UTF-8 and rejects overflow/type spoof',t=>{const state=open(path.join(temp(t),'state.sqlite'));try{assert.equal(MAX,10*1024*1024);const b=Buffer.alloc(MAX,97);assert.equal(classify(b),'txt');const f=save(state,owner,b,'txt');assert.equal(state.db.prepare('SELECT length(bytes) n FROM files WHERE id=?').get(f.id).n,MAX);assert.throws(()=>classify(Buffer.alloc(MAX+1,97)));assert.throws(()=>save(state,owner,Buffer.from('not image'),'png'));assert.throws(()=>classify(Buffer.from([255,0,1])));}finally{state.close();}});

test('shared conversation requires local opt-in plus exact confirmation, blocks other owners, shares history and memory',async t=>{
 let captured;const f=fixture(t,{sharedHistory:true,sharedMemory:true,llm:{chatComplete:async m=>{captured=m;return {content:'Shared reply'};}}});
 const id=f.store.createConversation('Desktop project');f.store.addMessage(id,{role:'user',content:'LOCAL_HISTORY_FACT'});f.store.addMemory('fact','LOCAL_MEMORY_FACT',10);f.store.addMemory('telegram:'+other,'OTHER_OWNER_SECRET',99);
 const forbidden=f.store.createConversation('Other owner');f.store.addMessage(forbidden,{role:'system',content:'',meta:{kind:'telegram-boundary',owner:other,marker:'other'}});f.state.db.prepare('INSERT INTO convs VALUES(?,?,?)').run(other,forbidden,'other');
 await f.msg('/history');assert.ok(f.sent.at(-1).markup.inline_keyboard.flat().some(b=>b.callback_data==='hist:'+id));assert.ok(!f.sent.at(-1).markup.inline_keyboard.flat().some(b=>b.callback_data==='hist:'+forbidden));
 let n=f.sent.length;await f.msg('/history '+id);let c=await f.confirmation(n);assert.ok(!JSON.stringify(f.sent).includes('LOCAL_HISTORY_FACT'));await f.cb(c.id,other);assert.equal(f.store.remoteBoundaries(id).length,0);
 f.store.addMessage(id,{role:'assistant',content:'updated before confirmation'});await f.cb(c.id);assert.match(f.sent.at(-1).text,/изменился/);assert.equal(f.store.remoteBoundaries(id).length,0);
 n=f.sent.length;await f.msg('/history '+id);c=await f.confirmation(n);await f.cb(c.id);assert.equal(f.store.remoteBoundaries(id)[0].owner,owner);assert.equal(f.store.hasRemoteMessages(id),true);assert.match(f.sent.at(-1).text,/LOCAL_HISTORY_FACT/);
 await f.msg('ask');await until(()=>f.jobs().some(j=>j.state==='done'));assert.equal(f.jobs()[0].conv,id);assert.match(JSON.stringify(captured),/LOCAL_HISTORY_FACT/);assert.match(JSON.stringify(captured),/LOCAL_MEMORY_FACT/);assert.doesNotMatch(JSON.stringify(captured),/OTHER_OWNER_SECRET/);assert.equal(f.store.listConversations().length,2);
 await f.restart({sharedHistory:false,sharedMemory:false});await f.msg('/history '+id);assert.match(f.sent.at(-1).text,/недоступен/);await f.msg('/result 1');assert.match(f.sent.at(-1).text,/недоступен/);assert.equal(f.store.hasRemoteMessages(id),true);
});

test('full core-agent flow: search, approved read, document creation, progress, file delivery confirmation',async t=>{
 let n=0;const f=fixture(t,{permissions:{stats:true,web:true,reader:true,files:true},llm:{chatComplete:async(m,o)=>{assert.equal(o.maxTokens,8192);n++;if(n===1)return {toolCalls:[{id:'s',name:'web.search',arguments:{query:'public facts'}}]};if(n===2){assert.match(m.at(-1).content,/example.org/);return {toolCalls:[{id:'r',name:'web.read',arguments:{url:'https://example.org/article'}}]};}if(n===3){assert.match(m.at(-1).content,/Public facts/);return {toolCalls:[{id:'f',name:'artifact.create',arguments:{name:'Report',format:'docx',text:'Public facts'}}]};}assert.match(m.at(-1).content,/Report.docx/);return {content:'Документ готов'};}}});
 await f.msg('Исследуй и создай документ');let c=await f.confirmation();assert.match(c.m.text,/Поисковая строка/);assert.equal(c.m.plain,true);assert.equal(f.outbound.length,0);await f.cb(c.id,other);assert.equal(f.outbound.length,0);let next=f.sent.length;await f.cb(c.id);await f.cb(c.id);c=await f.confirmation(next);assert.match(c.m.text,/https:\/\/example.org\/article/);await f.cb(c.id);await until(()=>f.jobs().some(j=>j.state==='done'));assert.equal(n,4);assert.equal(f.outbound.length,2);const job=f.jobs()[0];assert.deepEqual(f.store.getTask(job.task).steps.map(x=>x.name),['web.search','web.read','artifact.create']);assert.ok(f.sent.some(x=>x.text.includes('artifact.create')));
 const item=artifacts.list(f.state,owner)[0];assert.equal(item.name,'Report.docx');await f.msg('/files');assert.ok(f.sent.at(-1).markup.inline_keyboard.flat().some(b=>b.callback_data==='file:'+item.id));next=f.sent.length;await f.cb('file:'+item.id);c=await f.confirmation(next);assert.equal(f.docs.length,0);await f.cb(c.id);await f.cb(c.id);assert.equal(f.docs.length,1);assert.equal(f.docs[0].name,'Report.docx');assert.equal(f.docs[0].photo,false);
});

test('network confirmation expires and cannot be reused; cancellation unblocks pending approval',async t=>{
 let n=0;const f=fixture(t,{permissions:{web:true},approvalTtl:60,llm:{chatComplete:async()=>{n++;if(n===1||n===3)return {toolCalls:[{id:'r',name:'web.read',arguments:{url:'https://example.org/'}}]};return {content:'denied'};}}});
 await f.msg('first');let c=await f.confirmation();await until(()=>f.jobs().some(j=>j.state==='done'));await f.cb(c.id);assert.equal(f.outbound.length,0);const next=f.sent.length;await f.msg('second');c=await f.confirmation(next);await f.msg('/stop');await until(()=>f.jobs().some(j=>j.state==='cancelled'));await f.cb(c.id);assert.equal(f.outbound.length,0);
});

test('durable checkpoint resumes after worker restart without duplicating user prompt or artifact',async t=>{
 let n=0;const llm={chatComplete:async m=>{n++;if(n===1)return {content:'partial',toolCalls:[{id:'doc',name:'artifact.create',arguments:{name:'checkpoint',format:'txt',text:'done step'}}]};assert.ok(m.some(x=>x.role==='tool'&&x.content.includes('checkpoint.txt')));assert.ok(m.some(x=>x.role==='user'&&x.content==='original task'));return {content:'resumed finish'};}};
 const f=fixture(t,{steps:1,permissions:{files:true},llm});await f.msg('original task');await until(()=>f.jobs().some(j=>j.state==='interrupted'));const first=f.jobs()[0];assert.ok(f.state.db.prepare('SELECT history FROM checkpoints WHERE job=?').get(first.id).history.includes('checkpoint.txt'));assert.equal(artifacts.list(f.state,owner).length,1);
 await f.restart({steps:1,permissions:{files:true},llm});await f.msg('/continue '+first.id);await until(()=>f.jobs().some(j=>j.state==='done'));assert.equal(n,2);const [old,done]=f.jobs();assert.equal(old.state,'resumed');assert.equal(done.task,old.task);assert.equal(f.store.listMessages(done.conv).filter(x=>x.role==='user'&&x.content==='original task').length,1);assert.equal(artifacts.list(f.state,owner).length,1);assert.equal(f.state.db.prepare('SELECT history FROM checkpoints WHERE job=?').get(old.id).history,null);await f.msg('/continue '+old.id);assert.equal(f.jobs().length,2);
});

test('shared limits, 200 steps, context reservation and atomic tool batches; denied browser cannot raise limit',async()=>{
 const cfg={engine:{contextSize:131072},limits:{maxAgentSteps:100,defaultTokenBudget:65536,maxToolResultChars:20000}};assert.equal(policy({}).steps,30);assert.equal(limits({steps:200},cfg).steps,100);cfg.limits.maxAgentSteps=200;const l=limits({steps:0,contextBudget:98304},cfg);assert.equal(l.steps,200);assert.equal(l.maxTokens,8192);assert.equal(l.inputBudget,88064);assert.equal(l.inputBudget+l.maxTokens+2048,l.contextBudget);
 const group=[{role:'user',content:'a'.repeat(500)},{role:'assistant',content:'',tool_calls:[{id:'x',type:'function',function:{name:'a',arguments:JSON.stringify({text:'b'.repeat(500)})}},{id:'y',type:'function',function:{name:'b',arguments:'{}'}}]},{role:'tool',tool_call_id:'x',content:'X'},{role:'tool',tool_call_id:'y',content:'Y'},{role:'user',content:'latest'}];assert.ok(estimate(group)>500);assert.deepEqual(validHistory(group.slice(0,3)),[group[0]]);const fitted=fit(group,[],120);assert.deepEqual(fitted,[group.at(-1)]);assert.throws(()=>fit([{role:'user',content:'x'.repeat(4000)}],[],100));
 let calls=0;const agent=createAgent({autoRaiseBrowserLimit:false,llm:{chatComplete:async()=>{calls++;return {toolCalls:[{id:'x',name:'browser.goto',arguments:{}}]};}},tools:remoteTools({}),limits:{maxAgentSteps:1}});const r=await agent.run({prompt:'test'});assert.equal(r.reason,'max-steps');assert.equal(r.limit,1);assert.equal(calls,1);
});

test('progress is edited during a long action; no raw tool arguments in progress',async t=>{
 let n=0;const f=fixture(t,{permissions:{web:true},transport:async url=>{await sleep(2100);return response(url);},llm:{chatComplete:async()=>++n===1?{toolCalls:[{id:'r',name:'web.read',arguments:{url:'https://example.org/private-query'}}]}:{content:'done'}}});
 await f.msg('work');const c=await f.confirmation();await f.cb(c.id);await until(()=>f.edits.length>0||f.sent.some(x=>x.text.includes('→ web.read')),4000);await until(()=>f.jobs().some(j=>j.state==='done'),5000);assert.ok([...f.edits,...f.sent].some(x=>x.text.includes('web.read')));assert.ok(f.edits.every(x=>!x.text.includes('private-query')));
});
