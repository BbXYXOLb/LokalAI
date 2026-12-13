'use strict';
// Тесты инструментов: registry, fs (песочница), terminal, browser (фейк-адаптер),
// project (фейковый terminal). Без Electron, без сети, без модели.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const registryMod = require('../core/tools/registry');
const fsToolsMod = require('../core/tools/fs');
const termMod = require('../core/tools/terminal');
const browserMod = require('../core/tools/browser');
const projectMod = require('../core/tools/project');

async function main() {
  // Self-cleaning: remove temp directories left behind by previous
  // (forcibly killed) runs — the cleanup at the end of main doesn't always finish.
  const tmpRoot = os.tmpdir();
  for (const p of fs.readdirSync(tmpRoot)) {
    if (p.startsWith('lokalai-fs-') || p.startsWith('lokalai-out-') || p.startsWith('lokalai-proj-')) {
      try {
        fs.rmSync(path.join(tmpRoot, p), { recursive: true, force: true });
      } catch (e) {
        /* ignore */
      }
    }
  }
  // ---------- registry ----------
  const reg = registryMod.createRegistry();
  reg.register({
    name: 't.echo',
    description: 'echo',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    run: async (args) => ({ echoed: args.text }),
  });
  reg.register({
    name: 't.throw',
    description: 'throw',
    inputSchema: { type: 'object', properties: {} },
    run: async () => {
      throw new Error('внутренняя ошибка');
    },
  });
  assert.strictEqual(reg.names().length, 2, 'registry: 2 инструмента');
  assert.ok(reg.get('t.echo'), 'registry: get');
  const openai = reg.openai();
  assert.strictEqual(openai.length, 2, 'registry: openai() список');
  assert.strictEqual(openai[0].type, 'function', 'registry: openai() type');
  assert.strictEqual(openai[0].function.name, 't.echo', 'registry: openai() name');
  assert.deepStrictEqual(await reg.call('t.echo', { text: 'hi' }), { ok: true, result: { echoed: 'hi' } }, 'registry: call ok');
  let r = await reg.call('nope', {});
  assert.ok(!r.ok && /неизвестный/.test(r.error), 'registry: неизвестный инструмент');
  r = await reg.call('t.echo', {});
  assert.ok(!r.ok && /обязательного/.test(r.error), 'registry: отсутствует required');
  r = await reg.call('t.throw', {});
  assert.ok(!r.ok && /внутренняя ошибка/.test(r.error), 'registry: throw → ok:false');
  console.log('ok   - registry (7)');

  const verr = registryMod.validateArgs({ type: 'object', properties: { n: { type: 'number' } }, required: ['n'] }, { n: 'x' });
  assert.ok(verr && /number/.test(verr), 'validateArgs: тип');
  assert.strictEqual(registryMod.validateArgs({ type: 'object', properties: {} }, { a: 1 }), null, 'validateArgs: лишний ок');

  // ---------- fs (песочница) ----------
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'lokalai-fs-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'lokalai-out-'));
  const freg = registryMod.createRegistry();
  freg.addMany(fsToolsMod.createFsTools({ sandboxRoot: sandbox }));

  let fr = await freg.call('fs.write', { path: 'sub/hi.txt', content: 'привет' });
  assert.ok(fr.ok, 'fs.write: относительный путь');
  assert.strictEqual(fs.readFileSync(path.join(sandbox, 'sub', 'hi.txt'), 'utf8'), 'привет', 'fs.write: файл создан');

  fr = await freg.call('fs.read', { path: 'sub/hi.txt' });
  assert.ok(fr.ok && fr.result.content === 'привет', 'fs.read: чтение');

  fr = await freg.call('fs.list', { path: 'sub' });
  assert.ok(fr.ok && fr.result.entries.some((e) => e.name === 'hi.txt' && e.type === 'file'), 'fs.list: список');

  fr = await freg.call('fs.mkdir', { path: 'd1/d2' });
  assert.ok(fr.ok && fs.existsSync(path.join(sandbox, 'd1', 'd2')), 'fs.mkdir: вложенный');

  fr = await freg.call('fs.move', { from: 'sub/hi.txt', to: 'sub/hi2.txt' });
  assert.ok(fr.ok && fs.existsSync(path.join(sandbox, 'sub', 'hi2.txt')) && !fs.existsSync(path.join(sandbox, 'sub', 'hi.txt')), 'fs.move: переименование');

  fr = await freg.call('fs.delete', { path: 'sub/hi2.txt' });
  assert.ok(fr.ok && !fs.existsSync(path.join(sandbox, 'sub', 'hi2.txt')), 'fs.delete: файл');
  fr = await freg.call('fs.delete', { path: 'd1' });
  assert.ok(fr.ok && fr.result.wasDir === true && !fs.existsSync(path.join(sandbox, 'd1')), 'fs.delete: каталог');

  fr = await freg.call('fs.read', { path: path.join(outside, 'x.txt') });
  assert.ok(!fr.ok && /вне разрешённых/.test(fr.error), 'fs.read: вне разрешённых');
  fs.writeFileSync(path.join(outside, 'x.txt'), 'data');
  fr = await freg.call('fs.write', { path: path.join(outside, 'y.txt'), content: 'x' });
  assert.ok(!fr.ok && /вне разрешённых/.test(fr.error), 'fs.write: вне разрешённых');

  fr = await freg.call('fs.read', { path: '../secret.txt' });
  assert.ok(!fr.ok && /вне разрешённых/.test(fr.error), 'fs.read: ../ escape');

  const freg2 = registryMod.createRegistry();
  freg2.addMany(fsToolsMod.createFsTools({ sandboxRoot: sandbox, allowedReadPaths: [outside], maxReadChars: 2000 }));
  fr = await freg2.call('fs.read', { path: path.join(outside, 'x.txt') });
  assert.ok(fr.ok && fr.result.content === 'data', 'fs.read: разрешённый абсолютный путь');

  fs.writeFileSync(path.join(sandbox, 'big.txt'), 'a'.repeat(5000));
  fr = await freg2.call('fs.read', { path: 'big.txt' });
  assert.ok(fr.ok && fr.result.truncated === true && fr.result.content.length === 2000, 'fs.read: truncation');

  fr = await freg2.call('fs.write', { path: 'big.txt', content: 'new' });
  assert.ok(fr.ok && fs.readFileSync(path.join(sandbox, 'big.txt'), 'utf8') === 'new', 'fs.write: перезапись');

  // ---------- terminal ----------
  const treg = registryMod.createRegistry();
  treg.addMany(termMod.createTerminalTools({ sandboxRoot: sandbox, timeoutMs: 10000, blockedPatterns: ['rm -rf /'] }));

  let tr = await treg.call('terminal.run', { cmd: 'echo hello' });
  assert.ok(tr.ok && /hello/.test(tr.result.stdout) && tr.result.exit === 0, 'terminal.run: echo');

  tr = await treg.call('terminal.run', { cmd: 'exit 3' });
  assert.ok(tr.ok === false || tr.result.exit === 3, 'terminal.run: код выхода');

  tr = await treg.call('terminal.run', { cmd: 'echo one && echo two' });
  assert.ok(tr.ok && /one/.test(tr.result.stdout) && /two/.test(tr.result.stdout), 'terminal.run: цепочка');

  tr = await treg.call('terminal.run', { cmd: 'rm -rf /' });
  assert.ok(!tr.ok && /заблокирована/.test(tr.error), 'terminal.run: блок-лист');

  const childWait = '"' + process.execPath + '" -e "setTimeout(() => {}, 400)"';
  tr = await treg.call('terminal.run', { cmd: childWait });
  assert.ok(tr.ok && tr.result.exit === 0 && tr.result.ms >= 350, 'terminal.run: ждёт дочерний процесс без интерактивного stdin');

  fs.mkdirSync(path.join(sandbox, 'cwdtest'), { recursive: true });
  tr = await treg.call('terminal.run', { cmd: 'mkdir sub && exit 0', cwd: path.join(sandbox, 'cwdtest') });
  assert.ok(tr.ok && fs.existsSync(path.join(sandbox, 'cwdtest', 'sub')), 'terminal.run: cwd');

  assert.strictEqual(termMod.isBlocked('rm -rf /', ['rm -rf /']), 'rm -rf /', 'isBlocked: да');
  assert.strictEqual(termMod.isBlocked('ls', ['rm -rf /']), null, 'isBlocked: нет');

  // ---------- browser (фейк-адаптер) ----------
  const calls = [];
  const fakeAdapter = {
    async goto(url) {
      calls.push(['goto', url]);
      return { url, status: 200, title: 'T' };
    },
    async screenshot(args) {
      calls.push(['screenshot', args && args.path]);
      return { path: (args && args.path) || 'shot.png' };
    },
    async eval(args) {
      calls.push(['eval', args.expression]);
      return { result: 42 };
    },
    async click(args) {
      calls.push(['click', args.selector]);
      return { ok: true };
    },
    async type(args) {
      calls.push(['type', args.selector, args.text]);
      return { ok: true };
    },
    async close() {
      calls.push(['close']);
      return { ok: true };
    },
  };
  const breg = registryMod.createRegistry();
  const bset = browserMod.createBrowserTools({ createAdapter: async () => fakeAdapter });
  breg.addMany(bset.tools);

  let br = await breg.call('browser.goto', { url: 'https://example.com' });
  assert.ok(br.ok && br.result.title === 'T', 'browser.goto');
  br = await breg.call('browser.eval', { expression: '1+1' });
  assert.ok(br.ok && br.result.result === 42, 'browser.eval');
  br = await breg.call('browser.click', { selector: '#btn' });
  assert.ok(br.ok && br.result.ok === true, 'browser.click');
  br = await breg.call('browser.type', { selector: '#in', text: 'абв' });
  assert.ok(br.ok, 'browser.type');
  br = await breg.call('browser.screenshot', {});
  assert.ok(br.ok && br.result.path, 'browser.screenshot');
  br = await breg.call('browser.close', {});
  assert.ok(br.ok, 'browser.close');
  assert.ok(calls.some((c) => c[0] === 'close'), 'browser.close: адаптер закрыт');

  const breg2 = registryMod.createRegistry();
  const bset2 = browserMod.createBrowserTools({ createAdapter: async () => {
    throw new Error('playwright не установлен (npm i playwright)');
  } });
  breg2.addMany(bset2.tools);
  br = await breg2.call('browser.goto', { url: 'https://x' });
  assert.ok(!br.ok && /playwright/.test(br.error), 'browser: нет playwright → ok:false');
  await bset2.close();

  // ---------- project (фейковый terminal) ----------
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lokalai-proj-'));
  const termCalls = [];
  const preg = registryMod.createRegistry();
  preg.addMany(
    projectMod.createProjectTools({
      projectsDir: projDir,
      runTerminal: async (cmd, cwd) => {
        termCalls.push({ cmd, cwd });
        return { stdout: 'out', stderr: '', exit: 0, ms: 1 };
      },
    })
  );

  let pr = await preg.call('project.create', { name: 'demo', type: 'python' });
  assert.ok(pr.ok && fs.existsSync(path.join(projDir, 'demo', 'main.py')), 'project.create: python');
  pr = await preg.call('project.create', { name: 'web' });
  assert.ok(pr.ok && fs.existsSync(path.join(projDir, 'web', 'package.json')), 'project.create: npm (дефолт)');
  pr = await preg.call('project.create', { name: 'web' });
  assert.ok(pr.ok, 'project.create: повтор ок');

  pr = await preg.call('project.list', {});
  assert.ok(pr.ok && pr.result.projects.includes('demo') && pr.result.projects.includes('web'), 'project.list');

  pr = await preg.call('project.run', { name: 'demo' });
  assert.ok(pr.ok && termCalls.some((c) => c.cmd === 'python main.py' && c.cwd === path.join(projDir, 'demo')), 'project.run: python');
  pr = await preg.call('project.run', { name: 'web' });
  assert.ok(pr.ok && termCalls.some((c) => c.cmd === 'npm start'), 'project.run: npm');
  pr = await preg.call('project.test', { name: 'web' });
  assert.ok(pr.ok && termCalls.some((c) => c.cmd === 'npm test'), 'project.test: npm');
  pr = await preg.call('project.run', { name: 'нет-такого' });
  assert.ok(!pr.ok && /не найден/.test(pr.error), 'project.run: нет проекта');
  pr = await preg.call('project.create', { name: 'a b c' });
  assert.ok(!pr.ok && /недопустимое/.test(pr.error), 'project.create: плохое имя');

  fs.rmSync(sandbox, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
  fs.rmSync(projDir, { recursive: true, force: true });
  console.log('ok   - fs/terminal/browser/project');
}

main().then(
  () => {
    console.log('TOOLS-MOCK PASS');
    process.exit(0);
  },
  (e) => {
    console.error('TOOLS-MOCK FAIL:', e && e.stack ? e.stack : e);
    process.exit(1);
  }
);