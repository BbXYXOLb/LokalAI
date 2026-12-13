'use strict';

// Executed by node inside the container. Only the parent on the host can
// authorize a registry destination or a file export. Treat every frame as untrusted.
function worker() {
  const net = require('node:net');
  const fs = require('node:fs');
  const path = require('node:path');
  const http = require('node:http');
  const { spawn } = require('node:child_process');
  const send = (...frame) => process.stdout.write(JSON.stringify(frame) + '\n');
  const streams = new Map();
  let next = 0;
  const proxy = http.createServer((_, res) => res.writeHead(403).end());
  proxy.on('connect', (req, socket, head) => {
    const id = ++next;
    socket.pause();
    streams.set(id, socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => { streams.delete(id); send('end', id); });
    socket.on('data', chunk => send('data', id, chunk.toString('base64')));
    send('open', id, req.url);
    if (head.length) socket.unshift(head);
  });
  const lines = require('node:readline').createInterface({ input: process.stdin });
  lines.on('close', () => process.exit(1));
  let started = false;
  lines.on('line', line => {
    const frame = JSON.parse(line);
    if (!started) {
      started = true;
      proxy.listen(0, '127.0.0.1', () => run(frame).catch(err => { console.error(err.message); process.exit(1); }));
      return;
    }
    const [op, id, data] = frame;
    const socket = streams.get(id);
    if (!socket) return;
    if (op === 'ready') {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.resume();
    } else if (op === 'data') socket.write(Buffer.from(data, 'base64'));
    else socket.end();
  });
  async function run({ files, commands, cwd, outputs, collectJars }) {
    const root = '/tmp/project';
    fs.mkdirSync(root);
    for (const [file, content] of files) {
      fs.mkdirSync(path.dirname(root + '/' + file), { recursive: true });
      fs.writeFileSync(root + '/' + file, Buffer.from(content, 'base64'), { flag: 'wx', mode: 0o700 });
    }
    const port = proxy.address().port;
    const url = 'http://127.0.0.1:' + port;
    const env = { HOME: '/tmp', PATH: process.env.PATH, JAVA_HOME: process.env.JAVA_HOME,
      GRADLE_USER_HOME: '/tmp/gradle', GRADLE_OPTS: '-Dorg.gradle.workers.max=2 -Dorg.gradle.daemon=false',
      JAVA_TOOL_OPTIONS: '-Dhttps.proxyHost=127.0.0.1 -Dhttps.proxyPort=' + port,
      HTTPS_PROXY: url, https_proxy: url, npm_config_proxy: url, npm_config_https_proxy: url,
      GIT_TERMINAL_PROMPT: '0', CI: 'true', LANG: 'C.UTF-8' };
    let exit = 0;
    for (const pipeline of commands) {
      const children = pipeline.map(({ argv: [program, ...args] }, i) =>
        spawn(program, args, { cwd: path.join(root, cwd), env, stdio: [i ? 'pipe' : 'ignore', 'pipe', 'pipe'] }));
      const codes = await Promise.all(children.map((child, i) => new Promise(resolve => {
        const input = children[i + 1]?.stdin;
        const { merge } = pipeline[i];
        if (input) {
          // A consumer such as head can finish before its producer.
          const stop = () => { child.stdout.destroy(); if (merge) child.stderr.destroy(); };
          input.on('error', stop);
          input.on('close', stop);
          child.stdout.pipe(input, { end: false });
          if (merge) child.stderr.pipe(input, { end: false });
        } else {
          child.stdout.on('data', b => send('stdout', b.toString('base64')));
          if (merge) child.stderr.on('data', b => send('stdout', b.toString('base64')));
        }
        if (!merge) child.stderr.on('data', b => send('stderr', b.toString('base64')));
        child.on('error', e => { send('stderr', Buffer.from(e.message).toString('base64')); resolve(127); });
        child.on('close', (code, signal) => {
          input?.end();
          resolve(code ?? (input && signal === 'SIGPIPE' ? 0 : 1));
        });
      })));
      exit = codes.findLast(code => code !== 0) || 0;
      if (exit) break;
    }
    if (!exit && collectJars && fs.existsSync(root + '/build/libs')) {
      for (const name of fs.readdirSync(root + '/build/libs')) {
        if (/^[a-zA-Z0-9_][a-zA-Z0-9._+-]{0,150}\.jar$/.test(name)) outputs.push('build/libs/' + name);
      }
    }
    if (!exit) for (const file of outputs) {
      const dest = root + '/' + file;
      if (!fs.existsSync(dest)) continue;
      const stat = fs.lstatSync(dest);
      if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync(dest) !== dest || stat.size > 32 * 1024 * 1024) process.exit(1);
      const bytes = fs.readFileSync(dest);
      for (let i = 0; i < bytes.length; i += 49152) send('file', file, bytes.subarray(i, i + 49152).toString('base64'));
    }
    process.stdout.write(JSON.stringify(['done', exit]) + '\n', () => process.exit(0));
  }
}
module.exports = { worker };
