'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { test } = require('node:test');
const gen = require('../core/generation');
const config = require('../core/config');
const llm = require('../core/llm');
const compress = require('../core/compress');
const { createAgent } = require('../core/agent');
const { modelMetrics } = require('../main/workspace');
const { limits } = require('../telegram/performance');

test('validate reserve and use the measured slot instead of the configured maximum', () => {
  assert.throws(() => gen.validate({ ...gen.defaults, budget: 8000 }), /Бюджет/);
  assert.throws(() => gen.validate({ ...gen.defaults, reserve: 4000, output: 8000 }), /резерв/);
  assert.throws(() => gen.validate({ ...gen.defaults, threshold: 15000, budget: 20000 }), /Бюджет/);
  const cfg = { engine: { contextSize: 131072 }, generation: { profile: 'deep' } };
  const effective = gen.resolve(cfg, undefined, 65536);
  assert.equal(effective.budget, 65536);
  assert.ok(effective.threshold < effective.input);
  assert.equal(effective.output, 16384);
  const small = gen.resolve({ engine: { contextSize: 8192 } }, 'normal');
  assert.equal(small.output, 4096);
  assert.equal(small.input, 4096);
  assert.equal(limits({}, cfg).steps, 30);
  assert.ok(limits({}, cfg).contextBudget <= 98304);
  assert.equal(modelMetrics({ usage: {} }, 123).cached, null);
  assert.equal(modelMetrics({ usage: { prompt_tokens_details: { cached_tokens: 0 } } }, 123).cached, 0);
  assert.equal(modelMetrics({ usage: { prompt_tokens: 80, completion_tokens: 16 } }, 123).requestTokens, 96);
});

test('both llama-server API paths send actual sampling, cache and thinking fields', async () => {
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    calls.push(body);
    if (!body.stream) return res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'length' }] }));
    res.end('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const engine = config.getConfig().engine;
  const before = { ...engine };
  try {
    Object.assign(engine, { host: '127.0.0.1', port: server.address().port });
    const options = gen.sampling({ ...gen.defaults, output: 12000, reserve: 12000, temperature: 0.35,
      topP: .88, topK: 25, minP: .12, repeatPenalty: 1.15, frequencyPenalty: .3, presencePenalty: -.1,
      seed: 42, cache: false, thinking: 'on' });
    options.reasoningBudgetTokens = 384;
    const messages = [{ role: 'user', content: 'test' }];
    assert.equal((await llm.chatStream(messages, options)).finishReason, 'length');
    assert.equal((await llm.chatComplete(messages, options)).finishReason, 'length');
    for (const body of calls) {
      assert.deepEqual({ ...body, model: undefined, messages: undefined, stream: undefined, stream_options: undefined }, {
        model: undefined, messages: undefined, stream: undefined, stream_options: undefined,
        temperature: .35, max_tokens: 12000, top_p: .88, top_k: 25, min_p: .12, repeat_penalty: 1.15,
        frequency_penalty: .3, presence_penalty: -.1, seed: 42, cache_prompt: false, reasoning_budget_tokens: 384, chat_template_kwargs: { enable_thinking: true },
      });
    }
  } finally {
    Object.assign(engine, before);
    server.close();
    server.closeAllConnections();
  }
});

test('compression keeps the initial and current tasks and the entire last tool batch', async () => {
  const current = { role: 'user', content: 'Текущая задача' };
  const first = { role: 'user', content: 'Начальная задача' };
  const calls = { role: 'assistant', content: '', tool_calls: [{ id: 'a' }, { id: 'b' }] };
  const results = [{ role: 'tool', tool_call_id: 'a', content: 'one' }, { role: 'tool', tool_call_id: 'b', content: 'two' }];
  const messages = [first, { role: 'assistant', content: 'old'.repeat(500) }, current, calls, ...results];
  const compressed = await compress.prepareMessages(messages, 100, { keepRecent: 1, protect: (m) => m === current,
    summarizer: async () => 'summary', preserveOnFailure: true });
  assert.equal(compressed.did, true);
  assert.ok(compressed.messages.includes(first));
  assert.ok(compressed.messages.includes(current));
  assert.deepEqual(compressed.messages.slice(-3), [calls, ...results]);
});

test('broken or truncated arguments are regenerated and no partial tool batch executes', async () => {
  let count = 0;
  let toolCount = 0;
  const makeCall = (args, finishReason) => ({ toolCalls: [{ id: 'id', name: 'fs.read', arguments: args }], finishReason });
  const a = createAgent({
    generation: { ...gen.defaults, input: 10000, retries: 3, output: 9000 },
    llm: { async chatComplete(messages, options) {
      assert.equal(options.maxTokens, 9000);
      switch (++count) {
        case 1: throw new Error('HTTP 400: Failed to parse tool call arguments as JSON');
        case 2:
          assert.match(messages.at(-1).content, /полный JSON/);
          return makeCall('{"path":', 'length');
        case 3: return makeCall({ path: 'example' });
        default: return { content: 'done' };
      }
    } },
    tools: { openai: () => [], async call() { toolCount++; return { ok: true, result: 'read' }; } },
  });
  assert.equal((await a.run({ prompt: 'Read only one file' })).ok, true);
  assert.equal(toolCount, 1);
  assert.equal(gen.repeated('repeat fragment '.repeat(7)), true);
  assert.equal(gen.repeated('normal text'), false);
});

test('пустой content с reasoning не завершает агентную задачу успешно', async () => {
  const { createAgent } = require('../core/agent');
  const { resolve } = require('../core/generation');
  let calls = 0;
  const agent = createAgent({
    tools: { openai: () => [], call: async () => { throw new Error('Вызов инструмента не ожидался'); } },
    generation: { ...resolve({}, 'normal', 16384), retries: 1 },
    llm: { async chatComplete() {
      calls++;
      return { content: ' ', reasoning: 'Только рассуждение', finishReason: 'stop' };
    } },
  });
  const result = await agent.run({ prompt: 'Сделай проверяемый отчёт' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'llm-error');
  assert.match(result.error, /пустой ответ/);
  assert.equal(calls, 2);
});

test('budget split discards siblings and does not replay a successful operation', async () => {
  const effects = [];
  let turn = 0;
  const call = id => ({id, name:'document.section', arguments:{section:id}});
  const agent = createAgent({
    generation:{...gen.defaults,input:32000,output:4096,adaptiveCeiling:4096},
    tools:{openai:()=>[], async call(name,args) {
      effects.push(args.section);
      return {ok:true,result:args};
    }},
    llm:{async chatComplete(messages,options) {
      switch (++turn) {
        case 1:return {toolCalls:[call('first')]};
        case 2:return {finishReason:'length',toolCalls:[call('discard'),{...call('cut'),arguments:'{"section":'}]};
        case 3:
          assert.equal(options.budgetRetry.mode,'split');
          assert.match(messages.at(-1).content,/меньшие/);
          return {toolCalls:[{...call('first'),id:'replay'},call('second')]};
        case 4:return {toolCalls:[call('third')]};
        default:return {content:'done'};
      }
    }},
  });
  const result = await agent.run({prompt:'Prepare document sections'});
  assert.equal(result.ok,true);
  assert.deepEqual(effects,['first','second','third']);
});

test('successive cutoffs double within the configured budget and reject partial batches',async()=>{
  const sizes=[],effects=[];
  const agent=createAgent({
    generation:{...gen.defaults,budget:131072,input:32000,output:4096,adaptiveCeiling:32768,retries:3},
    tools:{openai:()=>[],async call(name,args){effects.push(args);return {ok:true,result:'ok'};}},
    llm:{async chatComplete(messages,opts){
      sizes.push(opts.maxTokens);
      if(sizes.length>4) return {content:'done'};
      return {toolCalls:[{name:'document.create',arguments:sizes.length===4?{title:'complete'}:'{"title":'}],
        finishReason:sizes.length===4?'tool_calls':'length'};
    }},
  });
  const result=await agent.run({prompt:'Create the document'});
  assert.equal(result.ok,true);
  assert.deepEqual(sizes.slice(0,4),[4096,8192,16384,32768]);
  assert.deepEqual(effects,[{title:'complete'}]);
});

test('array fragments require the original schema after assembly',()=>{
  const schemas=[{function:{name:'data.save',parameters:{type:'object',properties:{
    rows:{type:'array',items:{type:'integer'},minItems:3}},required:['rows']}}}];
  const parts=require('../core/generation-parts').beginParts(schemas,'data.save',4);
  const push=args=>parts.accept({toolCalls:[{id:'p',name:'runtime_part',arguments:args}]},parts.request(4096).schema);
  assert.equal(push({field:'rows',base:{},index:1,total:2,part:[1,2]}),null);
  assert.deepEqual(push({index:2,total:2,part:[3]}).arguments.rows,[1,2,3]);
});

test('second cutoff repeats only the missing frame, then dispatches one validated array',async()=>{
  const effects=[],indices=[];
  const agent=createAgent({
    generation:{...gen.defaults,budget:65536,input:32000,output:4096,adaptiveCeiling:4096,retries:2},
    tools:{openai:()=>[{function:{name:'data.save',parameters:{type:'object',properties:{
      rows:{type:'array',items:{type:'integer'},minItems:3}},required:['rows']}}}],
      async call(name,args){effects.push([name,args]);return {ok:true,result:'ok'};}},
    llm:{async chatComplete(messages,opts){
      if(effects.length) return {content:'done'};
      const i=opts.budgetRetry?.part;
      indices.push(i);
      if(!i || indices.length===3) return {finishReason:'incomplete-tool-call',
        toolDiagnostic:{tool:i?'runtime_part':'data.save',finish:'length',maxTokens:4096}};
      return {finishReason:'tool_calls',toolCalls:[{id:'p'+i,name:'runtime_part',arguments:i===1 ?
        {field:'rows',base:{},index:i,total:2,part:[1,2]}:{index:i,total:2,part:[3]}}]};
    }},
  });
  const result=await agent.run({prompt:'Save all rows'});
  assert.equal(result.ok,true);
  assert.deepEqual(indices,[undefined,1,2,2]);
  assert.deepEqual(effects,[['data.save',{rows:[1,2,3]}]]);
});

test('allocation accounts for each independent ceiling, including the remaining task budget',()=>{
  const cfg={budget:131072,output:16384,reserve:32768};
  const request={input:32000,project:8192,engine:10000,requested:16384};
  assert.equal(gen.allocate(cfg,request).output,8192);
  assert.equal(gen.allocate(cfg,{...request,remaining:32512}).output,512);
  assert.equal(gen.allocate(cfg,{...request,input:131000}).output,72);
  assert.equal(gen.allocate(cfg,{...request,external:1152}).output,1152);
});

test('failed final replacement leaves original intact and cleans only its own temporary file', t=>{
  const fs=require('node:fs'),path=require('node:path');
  // Windows TEMP may use an 8.3 alias. Exercise the final rename, not
  // fs.edit's independent guard against a noncanonical sandbox root.
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(require('node:os').tmpdir(),'atomic-write-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const target=path.join(root,'original');
  fs.writeFileSync(target,'before');
  const tools=require('../core/tools/fs').createFsTools({sandboxRoot:root});
  const rename=fs.renameSync;
  const attempted=[];
  t.mock.method(fs,'renameSync',(src,dest)=>{
    if (dest===target) {
      attempted.push(fs.readFileSync(src,'utf8'));
      throw Object.assign(new Error('locked'),{code:'EPERM'});
    }
    return rename(src,dest);
  });
  for (const [name,args] of [['fs.write',{content:'after'}],['fs.edit',{before:'before',after:'after'}]]) {
    assert.throws(()=>tools.find(t=>t.name===name).run({path:'original',...args}),{code:'EPERM'});
    assert.deepEqual(fs.readdirSync(root),['original']);
    assert.equal(fs.readFileSync(target,'utf8'),'before');
  }
  assert.deepEqual(attempted,['after','after']);
});

test('edit closes the original before Windows replacement and exclusive creation reports EEXIST', t=>{
  const fs=require('node:fs'),path=require('node:path');
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(require('node:os').tmpdir(),'edit-handle-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const target=path.join(root,'item');
  fs.writeFileSync(target,'before');
  const tools=require('../core/tools/fs').createFsTools({sandboxRoot:root});
  const {openSync,closeSync,renameSync}=fs;
  const handles=new Set();
  t.mock.method(fs,'openSync',(file,...args)=>{
    const fd=openSync(file,...args);
    if (file===target) handles.add(fd);
    return fd;
  });
  t.mock.method(fs,'closeSync',fd=>{handles.delete(fd);return closeSync(fd);});
  t.mock.method(fs,'renameSync',(src,dest)=>{
    if (dest===target) assert.equal(handles.size,0);
    return renameSync(src,dest);
  });
  assert.throws(()=>tools.find(t=>t.name==='fs.write').run({path:'item',content:'other'},{createOnly:true}),{code:'EEXIST'});
  tools.find(t=>t.name==='fs.edit').run({path:'item',before:'before',after:'after'});
  assert.equal(fs.readFileSync(target,'utf8'),'after');
});
