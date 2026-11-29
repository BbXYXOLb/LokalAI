'use strict';
// Тесты MCP-клиента (core/tools/mcp.js): фейковый stdio-сервер (отдельный
// процесс) и фейковый http-сервер. Без Electron, без внешних MCP-SDK.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const mcp = require('../core/tools/mcp');
const { createRegistry } = require('../core/tools/registry');

// Фейковый MCP-сервер: newline-JSON по stdio (initialize/tools/list/tools/call).
const FAKE_SERVER = `
let buf = '';
process.stdin.on('data', (c) => {
  buf += c.toString('utf8');
  let idx;
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let req;
    try { req = JSON.parse(line); } catch (e) { continue; }
    if (req.method === 'initialize') {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-mcp', version: '0.0.1' } } }));
    } else if (req.method === 'tools/list') {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { tools: [
        { name: 'echo', description: 'echo back', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
        { name: 'fail', description: 'always fails', inputSchema: { type: 'object', properties: {} } },
      ] } }));
    } else if (req.method === 'tools/call') {
      const name = req.params && req.params.name;
      const args = (req.params && req.params.arguments) || {};
      if (name === 'echo') {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'echo: ' + (args.text || '') }], isError: false } }));
      } else if (name === 'fail') {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'что-то пошло не так' }], isError: true } }));
      } else {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'unknown tool' } }));
      }
    }
  }
});
`;

async function main() {
  // Self-cleaning: remove temp directories left behind by previous
  // (forcibly killed) runs — the cleanup at the end of main doesn't always finish.
  const tmpRoot = os.tmpdir();
  for (const p of fs.readdirSync(tmpRoot)) {
    if (p.startsWith('lokalai-mcp-')) {
      try {
        fs.rmSync(path.join(tmpRoot, p), { recursive: true, force: true });
      } catch (e) {
        /* ignore */
      }
    }
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lokalai-mcp-'));
  const serverFile = path.join(tmp, 'fake-mcp-server.js');
  fs.writeFileSync(serverFile, FAKE_SERVER, 'utf8');

  // ---------- stdio ----------
  const client = mcp.connectMcpStdio({ command: process.execPath, args: [serverFile] });
  const info = await client.initialize();
  assert.strictEqual(info.serverInfo.name, 'fake-mcp', 'stdio: initialize');
  const list = await client.listTools();
  assert.strictEqual(list.tools.length, 2, 'stdio: tools/list');
  const echo = await client.callTool('echo', { text: 'привет' });
  assert.strictEqual(echo.content[0].text, 'echo: привет', 'stdio: tools/call');
  const fail = await client.callTool('fail', {});
  assert.strictEqual(fail.isError, true, 'stdio: isError');
  let threw = false;
  try {
    await client.callTool('nope', {});
  } catch (e) {
    threw = true;
    assert.ok(/unknown tool/.test(e.message), 'stdio: ошибка сервера');
  }
  assert.ok(threw, 'stdio: unknown tool → reject');
  await client.close();

  // connectMcpServer: обёртка инструментов с префиксом.
  const conn = await mcp.connectMcpServer({ name: 'srv', command: process.execPath, args: [serverFile] });
  const names = conn.tools.map((t) => t.name);
  assert.deepStrictEqual(names, ['mcp__srv__echo', 'mcp__srv__fail'], 'server: имена инструментов');
  const reg = createRegistry();
  reg.addMany(conn.tools);
  const r1 = await reg.call('mcp__srv__echo', { text: 'x' });
  assert.ok(r1.ok && r1.result.content === 'echo: x', 'server: вызов через реестр');
  const r2 = await reg.call('mcp__srv__fail', {});
  assert.ok(r2.ok && r2.result.isError === true, 'server: isError пробрасывается');
  await conn.close();

  // addMcpTools: регистрация + лог + close; плохой сервер не роняет хороший.
  const logs = [];
  const reg2 = createRegistry();
  const closeMcp = await mcp.addMcpTools(reg2, [{ name: 'srv', command: process.execPath, args: [serverFile] }], (m) => logs.push(m));
  assert.ok(logs.some((l) => /MCP подключён: srv/.test(l)), 'addMcp: лог');
  assert.ok(reg2.get('mcp__srv__echo'), 'addMcp: инструмент зарегистрирован');
  const logs2 = [];
  const reg3 = createRegistry();
  await mcp.addMcpTools(reg3, [{ name: 'bad', command: process.execPath, args: [path.join(tmp, 'нет-такого.js')] }, { name: 'srv', command: process.execPath, args: [serverFile] }], (m) => logs2.push(m));
  assert.ok(logs2.some((l) => /не подключён/.test(l)), 'addMcp: лог об ошибке');
  assert.ok(reg3.get('mcp__srv__echo'), 'addMcp: второй сервер всё равно подключился');
  await closeMcp();
  console.log('ok   - mcp server/addMcp');

  // ---------- http ----------
  const srv = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      const r = JSON.parse(data);
      let result;
      if (r.method === 'initialize') {
        result = { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'http-mcp', version: '0.0.1' } };
      } else if (r.method === 'tools/list') {
        result = { tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }] };
      } else if (r.method === 'tools/call') {
        result = { content: [{ type: 'text', text: 'pong' }], isError: false };
      } else {
        result = {};
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: r.id, result }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const hclient = mcp.connectMcpHttp('http://127.0.0.1:' + port);
  const hinfo = await hclient.initialize();
  assert.strictEqual(hinfo.serverInfo.name, 'http-mcp', 'http: initialize');
  const hlist = await hclient.listTools();
  assert.strictEqual(hlist.tools.length, 1, 'http: tools/list');
  const hcall = await hclient.callTool('ping', {});
  assert.strictEqual(hcall.content[0].text, 'pong', 'http: tools/call');
  await hclient.close();
  await new Promise((r) => srv.close(r));
  console.log('ok   - mcp http (3)');

  fs.rmSync(tmp, { recursive: true, force: true });
}

main().then(
  () => {
    console.log('MCP-MOCK PASS');
    process.exit(0);
  },
  (e) => {
    console.error('MCP-MOCK FAIL:', e && e.stack ? e.stack : e);
    process.exit(1);
  }
);
  console.log('ok   - mcp stdio (6)');