'use strict';
// Deterministic OpenAI-compatible fault injector. No production substitutions.
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {setTimeout:delay}=require('node:timers/promises');
const http=require('node:http');
const {getConfig}=require('../core/config');

const call=(name,args,finish='tool_calls')=>({name,args,finish});
async function serve(t, respond, tls) {
  const requests=[], faults=[];
  async function handle(req,res) {
    try {
      if (['/apply-template','/tokenize'].includes(req.url)) return res.writeHead(404).end();
      assert.equal(req.method,'POST');
      assert.equal(req.url,'/v1/chat/completions');
      assert.match(req.headers['content-type'],/application\/json/);
      const chunks=[];
      for await (const chunk of req) chunks.push(chunk);
      const b=JSON.parse(Buffer.concat(chunks));
      assert.ok(b.model && b.messages.length && Number.isInteger(b.max_tokens) && b.max_tokens>0);
      assert.equal(!!b.stream,!tls);
      if (tls) assert.equal(req.headers.authorization,'Bearer mock');
      for (const s of b.tools||[]) assert.ok(s.type==='function' && s.function.name && s.function.parameters);
      for (const [i,m] of b.messages.entries()) {
        if (m.role==='tool') assert.ok(b.messages.slice(0,i).some(a=>a.tool_calls?.some(c=>c.id===m.tool_call_id)));
      }
      const n=requests.push(b);
      const r=respond(b,n);
      assert.ok(r,'Unexpected request '+n);
      if (r.http) return res.writeHead(r.http).end('offline');
      const usage={prompt_tokens:200,completion_tokens:r.finish==='length'?b.max_tokens:80};
      usage.total_tokens=usage.prompt_tokens+usage.completion_tokens;
      const tool=(name,args)=>({index:0,id:'call-'+n,type:'function',function:{name,arguments:typeof args==='string'?args:JSON.stringify(args)}});
      const data=r.name?{tool_calls:[tool(r.name,r.args)]}:{content:r.text||''};
      const finish=r.finish||'stop';
      if (tls) return res.end(JSON.stringify({choices:[{message:data,finish_reason:finish}],usage}));
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      const emit=(delta,finish_reason)=>res.write('data: '+JSON.stringify({choices:[{index:0,delta,finish_reason}],...(finish_reason&&{usage})})+'\r\n\r\n');
      for(let i=0;i<(r.thoughts||0);i++){
        if(res.destroyed) return;
        emit({reasoning_content:'Проверяю данные шага '+i+' перед продолжением. '});
        await delay(1);
      }
      if(r.reasoning) emit({reasoning_content:r.reasoning});
      if(r.late) emit({content:'stop'},'stop');
      if(r.name){
        const c=data.tool_calls[0],args=c.function.arguments;
        emit({tool_calls:[{...c,function:{name:r.name,arguments:args.slice(0,4)}}]});
        if(r.disconnect) { await delay(10);res.destroy();return; }
        if(r.cut) return res.end('data: {"choices":[');
        emit({tool_calls:[{index:0,function:{arguments:args.slice(4)}}]},finish);
      }else emit(data,finish);
      res.end('data: [DONE]\n\n');
    }catch(error){faults.push(error);res.writeHead(500).end();}
  }
  const server=tls?require('node:https').createServer(tls,handle):http.createServer(handle);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const port=server.address().port;
  const engine=getConfig().engine,old={...engine};
  if(!tls) Object.assign(engine,{host:'127.0.0.1',port,backend:'llama',apiKey:'',modelId:'fixture'});
  t.after(()=>{server.closeAllConnections();server.close();if(!tls)Object.assign(engine,old);if(faults.length) throw faults[0];});
  return {requests,url:'https://127.0.0.1:'+port+'/v1'};
}
module.exports={serve,call};
