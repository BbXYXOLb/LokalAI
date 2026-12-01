'use strict';
const { resolve } = require('../core/generation');
function int(v,min,max,fallback){return Number.isSafeInteger(v)&&v>=min&&v<=max?v:fallback;}
function policy(c={}){return {steps:int(c.steps,0,200,30),contextBudget:int(c.contextBudget,0,98304,0),permissions:{stats:c.permissions?.stats===true||(!c.permissions&&c.tools===true),web:c.permissions?.web===true,reader:c.permissions?.reader===true,files:c.permissions?.files===true},sharedHistory:c.sharedHistory===true,sharedMemory:c.sharedMemory===true};}
function legacyLimits(c={},cfg={}){const p=policy(c),l=cfg.limits||{},ctx=int(cfg.engine?.contextSize,16384,1048576,131072),out=int(l.maxOutputTokens,1024,16384,8192);const budget=Math.max(4096,Math.min(p.contextBudget||int(l.defaultTokenBudget,4096,98304,65536),98304,ctx));const output=Math.min(out,budget-4096>0?budget-4096:1024);const shared=int(l.maxAgentSteps,1,200,100);return {steps:Math.min(p.steps||shared,shared),contextBudget:budget,maxTokens:output,maxToolResultChars:int(l.maxToolResultChars,1000,100000,20000),maxResults:int(cfg.web?.maxResults,1,20,8),inputBudget:Math.max(1024,budget-output-2048),safety:cfg.safety||{},webEnabled:cfg.web?.enabled!==false,agentEnabled:cfg.agent?.enabled!==false};}
function limits(c = {}, cfg = {}) {
    const limits = legacyLimits(c, cfg);
    if (!cfg.generation) return limits;
    const profile = resolve(cfg, undefined, null, true);
    const requested = policy(c);
    const budget = Math.min(profile.budget, requested.contextBudget || 98304, 98304);
    const output = Math.min(profile.output, 16384, Math.max(1, budget - 3072));
    const input = Math.max(1, budget - Math.max(output, Math.min(profile.reserve, budget - 3072)) - 2048);
    const settings = { ...profile, budget, input, output, threshold: Math.min(input, profile.threshold),
        reserve: Math.min(profile.reserve, budget - input), retries: Math.min(profile.retries, 2), repeatedActions: true };
    return { ...limits, contextBudget: budget, inputBudget: input, maxTokens: output, generation: settings,
        steps: Math.min(requested.steps || profile.steps, profile.steps, 200), maxToolResultChars: Math.min(profile.toolChars, 100000) };
}
// Count all serialized fields, including tool call arguments and schemas. Estimate only.
function estimate(messages,tools=[]){return Math.ceil(JSON.stringify(messages).length/2)+Math.ceil(JSON.stringify(tools).length/2)+messages.length*12;}
function validHistory(messages){if(!Array.isArray(messages))return [];const out=[];for(let i=0;i<messages.length;i++){const m=messages[i];if(!m||!['system','user','assistant','tool'].includes(m.role)||typeof m.content!=='string')continue;if(m.role==='tool')continue;if(m.role==='assistant'&&Array.isArray(m.tool_calls)){const ids=m.tool_calls.map(t=>t?.id);let j=i+1,group=[];while(j<messages.length&&messages[j]?.role==='tool'){group.push(messages[j++]);}if(ids.length&&m.tool_calls.every(t=>t&&typeof t.id==='string'&&t.type==='function'&&typeof t.function?.name==='string'&&typeof t.function?.arguments==='string')&&new Set(ids).size===ids.length&&group.length===ids.length&&new Set(group.map(t=>t.tool_call_id)).size===ids.length&&group.every(t=>ids.includes(t.tool_call_id))){out.push(m,...group);}else if(m.content)out.push({role:'assistant',content:m.content});i=j-1;continue;}out.push({role:m.role,content:m.content});}return out;}
function fit(messages,tools,budget,preserveFirst=false){let a=validHistory(messages);if(estimate(a,tools)<=budget)return a;while(estimate(a,tools)>budget){const firstUser=preserveFirst?a.findIndex(m=>m.role==='user'):-1;const i=a.findIndex((m,k)=>k<a.length-1&&k!==firstUser&&m.role!=='system'&&m.role!=='tool');if(i<0)break;let n=1;if(a[i].tool_calls)while(a[i+n]?.role==='tool')n++;if(i+n>=a.length)break;a.splice(i,n);}if(estimate(a,tools)>budget)throw Error('Контекст превышает безопасный бюджет; сократите последнее сообщение');return a;}
module.exports={policy,limits,estimate,validHistory,fit};
