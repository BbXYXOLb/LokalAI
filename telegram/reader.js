'use strict';
// No remote HTML is ever loaded into Chromium. Only escaped, inert text is rendered.
const { capture } = require('./artifacts');
const WINDOW=6000;
function escape(s){return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function render(data){return '<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'"><style>body{background:#fff;color:#111;margin:32px;font:18px/1.5 Arial,sans-serif;overflow-wrap:anywhere}pre{white-space:pre-wrap;font:inherit}small{color:#444}</style></head><body><small>Безопасное текстовое представление · '+escape(data.url)+'</small><h1>'+escape(data.title)+'</h1><pre>'+escape(data.text)+'</pre></body></html>';}
async function screenshot(data,signal){
  if(signal?.aborted)throw Error('Отменено');
  let browser,ctx;const close=()=>{void browser?.close().catch(()=>{});};signal?.addEventListener('abort',close,{once:true});
  try{const {chromium}=require('playwright');browser=await chromium.launch({headless:true,chromiumSandbox:true,timeout:15000});if(signal?.aborted)throw Error('Отменено');ctx=await browser.newContext({offline:true,javaScriptEnabled:false,serviceWorkers:'block',acceptDownloads:false,viewport:{width:1100,height:1400}});await ctx.route('**/*',r=>r.abort());const page=await ctx.newPage();await page.setContent(render(data),{waitUntil:'domcontentloaded',timeout:10000});const bytes=await page.screenshot({timeout:10000,fullPage:false});if(signal?.aborted)throw Error('Отменено');return bytes;}
  catch{throw Error('Безопасный Chromium недоступен или снимок отменён');}
  finally{signal?.removeEventListener('abort',close);try{await ctx?.close();}catch{}try{await browser?.close();}catch{}}
}
function reader({web,state,owner,signal,shot=screenshot}){let stack=[],pos=0;
  const current=()=>{if(!stack.length)throw Error('Сначала откройте страницу');return stack.at(-1);};
  const view=()=>{const p=current();return {url:p.url,title:p.title,offset:pos,length:p.text.length,text:p.text.slice(pos,pos+WINDOW),links:p.links.map((x,i)=>({index:i+1,...x}))};};
  return {
    async open(url){const p=await web.read(url);if(signal?.aborted)throw Error('Отменено');stack.push(p);if(stack.length>8)stack.shift();pos=0;return view();},
    async follow(index){const link=current().links[index-1];if(!Number.isInteger(index)||!link)throw Error('Ссылка не найдена');return this.open(link.url);},
    scroll(offset){if(!Number.isInteger(offset))throw Error('Недопустимое смещение');pos=Math.max(0,Math.min(offset,Math.max(0,current().text.length-1)));return view();},
    back(){if(stack.length>1)stack.pop();pos=0;return view();},
    view,
    async capture(){const bytes=await shot(view(),signal);if(signal?.aborted)throw Error('Отменено');return capture(state,owner,bytes);},
    close(){stack=[];pos=0;return {closed:true};}
  };
}
module.exports={reader,render,screenshot};
