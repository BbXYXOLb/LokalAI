'use strict';
// Linux acceptance only. Never run unverified model output as host code.
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const {call}=require('./model-server.cjs');
const {createRegistry}=require('../core/tools/registry');
const {createFsTools}=require('../core/tools/fs');
const {createAgent}=require('../core/agent');
const gen=require('../core/generation');
const {chromium}=require('playwright');

const site={
  'index.html':'<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="style.css"><button>Click</button><output></output><script src="client.js"></script>',
  'style.css':'output {color: rgb(1, 2, 3)}',
  'client.js':"document.querySelector('button').onclick=()=>document.querySelector('output').textContent='Ready';"
};

function application(){
  const {DatabaseSync}=require('node:sqlite');
  const valid=require('is-number');
  const db=new DatabaseSync(__dirname+'/db.sqlite');
  db.exec('CREATE TABLE IF NOT EXISTS items(id INTEGER PRIMARY KEY, n INTEGER NOT NULL)');
  const server=require('node:http').createServer((req,res)=>{
    if(req.url==='/') return res.end(require('fs').readFileSync(__dirname+'/index.html'));
    const u=new URL(req.url,'http://localhost');
    if(u.pathname!=='/items')return res.writeHead(404).end();
    const n=u.searchParams.get('n');
    if(['POST','PUT'].includes(req.method)&&!valid(n))return res.writeHead(400).end();
    if(req.method==='POST')db.prepare('INSERT INTO items(n) VALUES (?)').run(Number(n));
    if(req.method==='PUT')db.prepare('UPDATE items SET n=? WHERE id=1').run(Number(n));
    if(req.method==='DELETE')db.exec('DELETE FROM items WHERE id=1');
    res.end(JSON.stringify(db.prepare('SELECT n FROM items ORDER BY id').all()));
  });
  server.on('close',()=>db.close());
  return server;
}
const crud={
  'package.json':JSON.stringify({name:'fixture',version:'1.0.0',dependencies:{'is-number':'file:./dep.tgz'}}),
  'server.cjs':'module.exports=('+application.toString()+')();',
  'index.html':`<!doctype html><input><button>POST</button><button>GET</button><button>PUT</button><button>DELETE</button><output></output>
  <script>document.onclick=async e=>{
    if(e.target.tagName!=='BUTTON')return;
    const r=await fetch('/items?n='+encodeURIComponent(document.querySelector('input').value),{method:e.target.textContent});
    document.querySelector('output').textContent=e.target.textContent+await r.text();
  }</script>`
};

async function run(t,s,server,files) {
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'accept-')));
  const browser=await chromium.launch({executablePath:process.env.LOKALAI_TEST_CHROMIUM});
  t.after(async()=>{await browser.close();fs.rmSync(root,{recursive:true,force:true});});
  const page=await browser.newPage();
  page.setDefaultTimeout(5000);
  const calls=Object.entries(files).map(([path,content])=>call('fs.write',{path,content}));
  await server(()=>calls.shift()||{text:'Ready'});
  const tools=createRegistry({closed:true}).addMany(createFsTools({sandboxRoot:root}));
  const agent=createAgent({tools,llm:{chatComplete:require('../core/llm').chatStream},
    generation:gen.resolve({},'standard',65536)});
  const result=await agent.run({prompt:'Создай и свяжи компоненты приложения'});
  s.retries=result.retries;
  s.status=result.reason;
  assert.ok(result.ok);
  assert.deepEqual(fs.readdirSync(root).sort(),Object.keys(files).sort());
  for(const [name,text] of Object.entries(files))assert.equal(fs.readFileSync(path.join(root,name),'utf8'),text);
  return {root,page};
}

module.exports=scenario=>{
  scenario('site',async(t,s,server)=>{
    const {root,page}=await run(t,s,server,site);
    const app=require('node:http').createServer((req,res)=>{
      const name=req.url.slice(1)||'index.html';
      if(!Object.hasOwn(site,name))return res.writeHead(404).end();
      res.setHeader('content-type',{'style.css':'text/css','client.js':'text/javascript','index.html':'text/html'}[name]);
      res.end(fs.readFileSync(path.join(root,name)));
    });
    await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
    t.after(()=>{app.closeAllConnections();app.close();});
    await page.goto('http://127.0.0.1:'+app.address().port);
    await page.click('button');
    assert.equal(await page.textContent('output'),'Ready');
    assert.equal(await page.locator('output').evaluate(e=>getComputedStyle(e).color),'rgb(1, 2, 3)');
  });
  scenario('crud',async(t,s,server)=>{
    const {root,page}=await run(t,s,server,crud);
    const archive=fs.readFileSync(process.env.LOKALAI_WEB_ACCEPTANCE);
    assert.equal(require('node:crypto').createHash('sha256').update(archive).digest('hex'),
      '7b75c1057198cf97696909a9bee176c9c5e9bcb5b03bf3ecef2f484defadd51e');
    fs.writeFileSync(path.join(root,'dep.tgz'),archive);
    execFileSync('npm',['install','--cache',path.join(root,'.cache'),'--offline','--ignore-scripts','--no-fund','--no-audit'],{cwd:root,stdio:'pipe'});
    const app=require(path.join(root,'server.cjs'));
    await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
    const base='http://127.0.0.1:'+app.address().port;
    const db=new (require('node:sqlite').DatabaseSync)(path.join(root,'db.sqlite'),{readOnly:true});
    try{
      const data=()=>db.prepare('SELECT n FROM items').all().map(row=>row.n);
      assert.equal((await fetch(base+'/items?n=x',{method:'POST'})).status,400);
      for(const browser of [false,true]){
        if(browser) await page.goto(base);
        for(const [method,n,expected] of [['POST',7,[7]],['GET',0,[7]],['PUT',9,[9]],['DELETE',0,[]]]){
          const body=JSON.stringify(expected.map(n=>({n})));
          if (browser) {
            await page.fill('input',String(n));
            await page.getByText(method,{exact:true}).click();
            await page.waitForFunction(text=>document.querySelector('output').textContent===text,method+body);
          }else{
            const r=await fetch(base+'/items?n='+n,{method});
            assert.equal(r.status,200);
            assert.equal(await r.text(),body);
          }
          assert.deepEqual(data(),expected);
        }
      }
    }finally{db.close();app.closeAllConnections();await new Promise(resolve=>app.close(resolve));}
  });
};
