'use strict';

const net = require('node:net');
const dns = require('node:dns');
const { spawn } = require('node:child_process');
const registries = new Set([
  'repo.maven.apache.org', 'repo1.maven.org', 'plugins.gradle.org', 'plugins-artifacts.gradle.org',
  'services.gradle.org', 'downloads.gradle.org', 'github.com', 'release-assets.githubusercontent.com',
  'objects.githubusercontent.com', 'maven.fabricmc.net', 'libraries.minecraft.net', 'piston-meta.mojang.com',
  'piston-data.mojang.com', 'registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org', 'dl.google.com',
]);
function destination(value) {
  if (typeof value !== 'string' || !value.endsWith(':443')) return null;
  const host = value.slice(0, -4).toLowerCase();
  return registries.has(host) ? host : null;
}

function publicAddress(host, options, callback) {
  dns.lookup(host, { family: 4 }, (err, ip) => {
    if (err) return callback(err);
    const [a,b] = ip.split('.').map(Number);
    if ([0,10,127].includes(a) || a >= 224 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 ||
        a === 192 && [0,168].includes(b) || a === 100 && b >= 64 && b < 128 || a === 198 && [18,19].includes(b)) {
      return callback(new Error('Недоступная сеть'));
    }
    callback(null, ip, 4);
  });
}

// Docker has no network interface except loopback. CONNECT tunnels are
// multiplexed over stdin/stdout, without host credentials or local DNS targets.
function attach(docker, args, options, payload, online, onOutput) {
  return new Promise((resolve, reject) => {
    const child = spawn(docker, args, { ...options, stdio: ['pipe','pipe','pipe'] });
    const sockets = new Map(), files = new Map();
    const result = { stdout: '', stderr: '', files };
    let buffer = '', failure, bytes = 0, connections = 0, traffic = 0;
    const fail = err => { failure ||= err; child.kill(); };
    child.on('error', fail);
    child.stdin.on('error', () => {});
    const send = (...frame) => child.stdin.write(JSON.stringify(frame) + '\n');
    const limit = () => {
      if (traffic > 2 * 1024 ** 3 || child.stdin.writableLength > 96 * 1024 ** 2) {
        fail(new Error('Превышен лимит передачи данных контейнера'));
        return true;
      }
    };
    function receive([op, id, data]) {
      if (op === 'stdout' || op === 'stderr') {
        const chunk = Buffer.from(id, 'base64');
        onOutput?.(op, chunk);
        if (result[op].length + chunk.length > 64000) result.outputTruncated = true;
        result[op] = (result[op] + chunk.toString('utf8')).slice(-64000);
      } else if (op === 'file') {
        const jar = payload.collectJars && typeof id === 'string' && /^build\/libs\/[a-zA-Z0-9_][a-zA-Z0-9._+-]{0,150}\.jar$/.test(id);
        if ((!payload.outputs.includes(id) && !jar) || !data?.length || (bytes += data.length) > 64 * 1024 ** 2 || files.size > 64) throw new Error('Недопустимый артефакт');
        if (!files.has(id)) files.set(id, []);
        files.get(id).push(Buffer.from(data, 'base64'));
      } else if (op === 'done' && Number.isInteger(id)) result.exit = id;
      else if (op === 'open') {
        const host = online && destination(data);
        if (!Number.isSafeInteger(id) || sockets.has(id) || ++connections > 4096) throw new Error('Недопустимый запрос сети');
        if (!host || sockets.size >= 48) { send('end', id); return; }
        const socket = net.connect({ host, port: 443, family: 4, lookup: publicAddress });
        sockets.set(id, socket);
        socket.setTimeout(60000, () => socket.destroy());
        socket.on('connect', () => send('ready', id));
        socket.on('data', chunk => {
          traffic += chunk.length;
          if (!limit() && !send('data', id, chunk.toString('base64'))) socket.pause();
        });
        socket.on('error', () => socket.destroy());
        socket.on('close', () => { sockets.delete(id); if (!child.stdin.destroyed) send('end', id); });
      } else if (op === 'data' && sockets.has(id)) {
        const socket = sockets.get(id);
        traffic += data.length;
        if (limit()) return;
        if (socket.writableLength > 4 * 1024 ** 2) return socket.destroy();
        socket.write(Buffer.from(data, 'base64'));
      } else if (op === 'end') sockets.get(id)?.destroy();
    }
    child.stdin.on('drain', () => { for (const socket of sockets.values()) socket.resume(); });
    child.stderr.on('data', b => { result.stderr = (result.stderr + b).slice(-64000); });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', text => {
      buffer += text;
      let end;
      try {
        while ((end = buffer.indexOf('\n')) >= 0) {
          receive(JSON.parse(buffer.slice(0, end)));
          buffer = buffer.slice(end + 1);
        }
        if (buffer.length > 256 * 1024) throw new Error('Слишком большое сообщение контейнера');
      } catch (error) { fail(error); }
    });
    child.on('close', code => {
      for (const socket of sockets.values()) socket.destroy();
      if (failure) return reject(failure);
      if (code !== 0 || result.exit === undefined) return reject(new Error(result.stderr.slice(-500) || 'Docker прервал изолированное выполнение'));
      resolve(result);
    });
    child.stdin.write(JSON.stringify(payload) + '\n');
  });
}
module.exports = { attach, destination, registries };
