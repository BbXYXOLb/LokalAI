'use strict';
// HTTPS-only, no proxy, cookies, credentials, automatic redirects or DNS re-resolution.
const https = require('node:https');
const dns = require('node:dns/promises');
const net = require('node:net');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { parseDDG, parseBing, extractText, extractTitle, decodeEntities } = require('../core/tools/web');
const BODY_LIMIT = 2 * 1024 * 1024;
function publicIPv4(ip) {
  if (net.isIP(ip) !== 4) return false;
  const [a,b,c] = ip.split('.').map(Number);
  return !(a===0 || a===10 || a===127 || a>=224 || (a===100&&b>=64&&b<=127) || (a===169&&b===254) || (a===172&&b>=16&&b<=31) || (a===192&&(b===168||b===0||(b===88&&c===99))) || (a===198&&(b===18||b===19||(b===51&&c===100))) || (a===203&&b===0&&c===113));
}
function publicUrl(raw) {
  if(typeof raw!=='string'||raw.length>2048||/[\s\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\\]/u.test(raw)) throw Error('Недопустимый URL');
  const u=new URL(raw);
  const host=u.hostname.toLowerCase();
  if(u.protocol!=='https:' || u.username || u.password || u.port && u.port!=='443' || !/^[a-z0-9.-]+$/.test(host) || !host.includes('.') || host.endsWith('.') || net.isIP(host) || /(?:^|\.)(?:localhost|local|internal|lan|home|onion|test|invalid|example|arpa)$/.test(host) || host==='api.telegram.org') throw Error('Разрешены только публичные HTTPS-сайты');
  u.hash='';
  return u;
}
function abortable(p, signal) {
  if(signal.aborted) return Promise.reject(Error('Отменено'));
  return new Promise((resolve,reject)=>{const abort=()=>reject(Error('Отменено'));signal.addEventListener('abort',abort,{once:true});Promise.resolve(p).then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));});
}
async function resolvePublic(host, {lookup=dns.lookup,signal=AbortSignal.timeout(10000)}={}) {
  if(signal.aborted) throw Error('Отменено');
  const rows=await abortable(lookup(host,{all:true,family:4,verbatim:true}),signal);
  if(!Array.isArray(rows)||!rows.length||rows.some(r=>r.family!==4||!publicIPv4(r.address))) throw Error('DNS: непубличный адрес');
  return rows[0].address;
}
async function fetchPublic(raw, {signal,lookup=dns.lookup,request=https.request,allowed=()=>true}={}) {
  const u=publicUrl(raw);
  if(!allowed())throw Error('Отменено');
  const s=signal?AbortSignal.any([signal,AbortSignal.timeout(25000)]):AbortSignal.timeout(25000);
  const ip=await resolvePublic(u.hostname,{lookup,signal:s});
  if(s.aborted||!allowed()) throw Error('Отменено');
  return new Promise((resolve,reject)=>{
    const req=request(u,{method:'GET',agent:false,family:4,autoSelectFamily:false,servername:u.hostname,rejectUnauthorized:true,signal:s,maxHeaderSize:16384,
      lookup:(host,opts,cb)=>host!==u.hostname?cb(Error('DNS mismatch')):opts.all?cb(null,[{address:ip,family:4}]):cb(null,ip,4),
      headers:{'User-Agent':'LokalAI-PublicReader/1.0','Accept':'text/html,text/plain,application/xhtml+xml','Accept-Encoding':'identity','Connection':'close'}},res=>{
      const status=res.statusCode||0;
      if(res.socket?.remoteAddress!==ip){res.destroy();return reject(Error('IP mismatch'));}
      if(status>=300&&status<400){res.destroy();return reject(Error('Редирект запрещён: откройте конечный URL отдельно'));}
      if(status>=400||status<200){res.destroy();return reject(Error('HTTP '+status));}
      const type=String(res.headers['content-type']||'').split(';')[0].trim().toLowerCase();
      if(!['text/html','text/plain','application/xhtml+xml'].includes(type)||!['','identity'].includes(String(res.headers['content-encoding']||'').toLowerCase())||Number(res.headers['content-length'])>BODY_LIMIT){res.destroy();return reject(Error('Тип или размер ответа не разрешён'));}
      let size=0;const chunks=[];
      res.on('data',b=>{size+=b.length;if(size>BODY_LIMIT){res.destroy(Error('Лимит ответа'));return;}chunks.push(b);});
      res.on('error',reject);res.on('aborted',()=>reject(Error('Ответ прерван')));
      res.on('end',()=>resolve({url:u.href,status,type,html:Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error',reject);req.end();
  });
}
function clean(value,max=120000){return String(value||'').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/gu,'').slice(0,max);}
function pageData(r){
  const html=String(r.html||''); const links=[];const seen=new Set();
  if(r.type!=='text/plain')for(const m of html.matchAll(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a\s*>/gi)){
    try{const url=publicUrl(new URL(decodeEntities(m[1]??m[2]),r.url).href).href;if(seen.has(url))continue;seen.add(url);links.push({url,title:clean(extractText(m[3]),160)||url});if(links.length>=40)break;}catch{}
  }
  return {url:r.url,title:clean(extractTitle(html),300),text:clean(r.type==='text/plain'?html:extractText(html)),links};
}
function parseSearch(kind,html,max){return (kind==='ddg'?parseDDG:parseBing)(html,max);}
// A malicious page cannot indefinitely block the polling/stop event loop via regex parsing.
function parseBounded(kind,data,max,signal){if(signal?.aborted)return Promise.reject(Error('Отменено'));if(Buffer.byteLength(String(data.html||''))>BODY_LIMIT)return Promise.reject(Error('Лимит HTML'));return new Promise((resolve,reject)=>{let worker,finished=false,timer;const finish=(err,result)=>{if(finished)return;finished=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);if(worker)void worker.terminate().catch(()=>{});err?reject(err):resolve(result);};const abort=()=>finish(Error('Отменено'));try{worker=new Worker(path.join(__dirname,'parse-worker.js'),{workerData:{kind,data,max},resourceLimits:{maxOldGenerationSizeMb:64,maxYoungGenerationSizeMb:16}});timer=setTimeout(()=>finish(Error('Лимит времени разбора HTML')),5000);signal?.addEventListener('abort',abort,{once:true});worker.once('message',m=>m.ok?finish(null,m.value):finish(Error('Ошибка разбора HTML')));worker.once('error',()=>finish(Error('Ошибка разбора HTML')));worker.once('exit',()=>finish(Error('Разбор HTML завершён без результата')));if(signal?.aborted)abort();}catch{finish(Error('Разбор HTML недоступен'));}});}
function publicWeb({approve,signal,transport=fetchPublic,maxResults=8,alive=()=>true}={}) {
  async function get(url){const u=publicUrl(url).href;if(signal?.aborted||!alive())throw Error('Отменено');if(!await approve('HTTPS GET',u)){const e=Error('Запрос не подтверждён');e.code='DENIED';throw e;}if(signal?.aborted||!alive())throw Error('Отменено');try{return await transport(u,{signal,allowed:alive});}catch{const e=Error('Публичный сайт недоступен или отклонён политикой сети');e.code='NET';throw e;}}
  return {
    async read(url){return parseBounded('page',await get(url),0,signal);},
    async search(query){if(typeof query!=='string'||!query.trim()||query.length>400||/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(query))throw Error('Недопустимый поисковый запрос');
      const q=encodeURIComponent(query),max=Math.max(1,Math.min(20,maxResults));let result=[];
      try{result=await parseBounded('ddg',await get('https://html.duckduckgo.com/html/?q='+q),max,signal);}catch(e){if(e.code!=='NET')throw e;}
      if(!result.length)result=await parseBounded('bing',await get('https://www.bing.com/search?q='+q),max,signal);
      return result.flatMap(x=>{try{return [{url:publicUrl(x.url).href,title:clean(x.title,200),snippet:clean(x.snippet,500)}];}catch{return [];}}).slice(0,max);
    }
  };
}
module.exports={publicIPv4,publicUrl,resolvePublic,fetchPublic,publicWeb,pageData,parseSearch,parseBounded};
