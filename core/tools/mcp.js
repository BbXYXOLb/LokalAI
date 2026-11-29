'use strict';
// MCP-клиент (ARCHITECTURE.md §8): JSON-RPC 2.0 по stdio и http.
// Внешний SDK не тянем: протокол простой (newline-JSON по stdio / POST).
//
// createMcpClient(transport) — клиент (initialize/tools/list/tools/call).
// connectMcpStdio({command,args}) / connectMcpHttp(url) — готовые транспорты.
// connectMcpServer(server) — инструменты mcp__<сервер>__<инструмент>.
const { spawn } = require('child_process');
const net = require('../net');

const MCP_PROTOCOL_VERSION = '2024-11-05';

// Транспорт: send(request, {onResult,onError}) | send(notification, null), close().
function createMcpClient(transport) {
  let nextId = 1;

  function request(method, params) {
    const id = nextId++;
    const req = { jsonrpc: '2.0', id, method, params: params || {} };
    return new Promise((resolve, reject) => {
      transport.send(req, {
        onResult: (result) => resolve(result),
        onError: (err) => reject(new Error('MCP ' + method + ': ' + (err && err.message ? err.message : JSON.stringify(err)))),
      });
    });
  }

  function notify(method, params) {
    transport.send({ jsonrpc: '2.0', method, params: params || {} }, null);
  }

  async function initialize() {
    const res = await request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'lokalai', version: '0.1.0' },
    });
    notify('notifications/initialized');
    return res;
  }

  const listTools = () => request('tools/list', {});
  const callTool = (name, args) => request('tools/call', { name, arguments: args || {} });

  return {
    initialize,
    listTools,
    callTool,
    close() {
      return transport.close();
    },
  };
}

// Транспорт stdio: процесс говорит newline-JSON в stdout.
function connectMcpStdio({ command, args: spawnArgs, env }) {
  const child = spawn(command, spawnArgs || [], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, env || {}),
    windowsHide: true,
  });
  let buf = '';
  const pending = Object.create(null);
  let stderrBuf = '';
  child.stdout.on('data', (c) => {
    buf += c.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (e) {
        continue; // не-JSON (лог сервера) — игнорируем
      }
      const slot = pending[msg.id];
      if (!slot) continue;
      delete pending[msg.id];
      if (msg.error) slot.onError(msg.error);
      else slot.onResult(msg.result);
    }
  });
  child.stderr.on('data', (c) => {
    stderrBuf += c.toString('utf8');
    if (stderrBuf.length > 8000) stderrBuf = stderrBuf.slice(-8000);
  });
  let exited = false;
  child.on('exit', () => {
    exited = true;
    const err = new Error('MCP-процесс завершился' + (stderrBuf ? ' (stderr: ' + stderrBuf.slice(-500) + ')' : ''));
    for (const k of Object.keys(pending)) {
      pending[k].onError(err);
      delete pending[k];
    }
  });
  const transport = {
    send(req, slot) {
      if (exited) {
        if (slot) slot.onError(new Error('MCP-процесс не запущен'));
        return;
      }
      if (slot) pending[req.id] = slot;
      child.stdin.write(JSON.stringify(req) + '\n');
    },
    close() {
      if (!exited) {
        try {
          child.kill();
        } catch (e) {
          /* ignore */
        }
      }
      return Promise.resolve();
    },
  };
  return createMcpClient(transport);
}

// Транспорт http: POST JSON-RPC на url (один запрос — один ответ).
function connectMcpHttp(url, { headers } = {}) {
  const transport = {
    send(req, slot) {
      if (!slot) return; // уведомления в http не нужны
      net
        .httpJson('POST', url, { headers: headers || {}, body: req, timeoutMs: 60000 })
        .then((r) => {
          const j = r.data || {};
          if (j.error) {
            slot.onError(new Error(j.error.message || 'MCP http error'));
          } else {
            slot.onResult(j.result !== undefined ? j.result : {});
          }
        })
        .catch((e) => {
          slot.onError(e);
        });
    },
    close() {
      return Promise.resolve();
    },
  };
  return createMcpClient(transport);
}

// Соединяется с одним MCP-сервером и отдаёт его инструменты.
// server: { name, command, args, env, url, headers }
async function connectMcpServer(server) {
  let client;
  if (String(server.url || '').startsWith('http')) {
    client = connectMcpHttp(server.url, { headers: server.headers });
  } else if (server.command) {
    client = connectMcpStdio({ command: server.command, args: server.args, env: server.env });
  } else {
    throw new Error('MCP-сервер «' + (server.name || '?') + '»: нужен command (stdio) или url (http)');
  }
  await client.initialize();
  const list = await client.listTools();
  const prefix = 'mcp__' + String(server.name || 'server').replace(/[^a-zA-Z0-9_-]/g, '_') + '__';
  const tools = (list.tools || []).map((t) => ({
    name: prefix + t.name,
    description: t.description || 'MCP ' + t.name + ' (сервер ' + (server.name || '?') + ')',
    inputSchema: t.inputSchema || { type: 'object', properties: {} },
    async run(args) {
      const r = await client.callTool(t.name, args);
      // r: { content: [{type:'text',text}], isError }
      const text = (r.content || [])
        .map((c) => (c && c.text ? c.text : JSON.stringify(c)))
        .join('\n');
      return { content: text, isError: !!r.isError, raw: r };
    },
  }));
  return { tools, close: () => client.close() };
}

// Подключает все серверы из config.mcp.servers и регистрирует инструменты.
// Ошибка одного сервера не роняет остальных. Возвращает close().
async function addMcpTools(registry, servers, log) {
  const closers = [];
  for (const s of servers || []) {
    try {
      const c = await connectMcpServer(s);
      closers.push(c.close);
      c.tools.forEach((t) => registry.register(t));
      if (log) log('MCP подключён: ' + (s.name || '?') + ' (' + c.tools.length + ' инструментов)');
    } catch (e) {
      if (log) log('MCP ' + (s.name || '?') + ' не подключён: ' + String((e && e.message) || e));
    }
  }
  return () => Promise.all(closers.map((f) => f())).then(() => true);
}

module.exports = { createMcpClient, connectMcpStdio, connectMcpHttp, connectMcpServer, addMcpTools };