'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const root = path.resolve(process.argv[2]);
assert.ok(!fs.existsSync(path.join(root, 'data')));
assert.ok(!fs.existsSync(path.join(root, 'telegram', '.env')));
assert.ok(fs.existsSync(path.join(root, 'telegram', 'worker.js')));
assert.ok(!fs.readdirSync(path.join(root, 'telegram'), { recursive: true }).some((file) =>
  /(?:^|[\\/])(?:data|secrets?|token\.dpapi|.*\.session|.*\.sqlite)(?:[\\/]|$)/i.test(file)));
const source = fs.readFileSync(path.join(root, 'main', 'main.js'), 'utf8');
assert.doesNotMatch(source, /telegram-personal-assistant|integration.*patch\.js/);
const { startTelegramIntegration } = require(path.join(root, 'telegram', 'integration.js'));
assert.equal(startTelegramIntegration(), false);
let launches = 0;
assert.equal(startTelegramIntegration({ read: () => ({ enabled: true }), launch: () => launches++ }), true);
assert.equal(launches, 1);
console.log('PACKAGED TELEGRAM PASS');

if (process.env.LOKALAI_PACKAGED_GUI === '1') {
  void (async () => {
    const { _electron } = require('playwright');
    const { once } = require('node:events');
    const configFile = path.join(root, 'config', 'config.json');
    const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    config.engine.autoStart = false;
    fs.writeFileSync(configFile, JSON.stringify(config));
    fs.symlinkSync(path.resolve(__dirname, '..', 'node_modules'), path.join(root, 'node_modules'), 'junction');
    const electron = await _electron.launch({ args: [root, '--user-data-dir=' + path.join(root, 'test-profile'),
      ...(process.env.LOKALAI_TEST_NO_SANDBOX === '1' ? ['--no-sandbox'] : [])] });
    const output = [];
    const child = electron.process();
    child.stderr?.on('data', (value) => output.push(String(value)));
    try {
      const window = await electron.firstWindow();
      await window.getByText('Чем помочь?').waitFor();
      const telegram = await window.evaluate(() => window.api.invoke('telegram:settings'));
      assert.equal(telegram.config.enabled, false);
      assert.equal(telegram.status.reason, 'disabled');
      assert.doesNotMatch(output.join(''), /telegram-personal-assistant|MODULE_NOT_FOUND/);
      console.log('PACKAGED TELEGRAM ELECTRON PASS');
      if (process.platform !== 'win32') {
        const model = path.join(root, 'Модель с пробелами.gguf');
        const binary = path.join(root, 'llama-server');
        fs.writeFileSync(model, Buffer.from([71, 71, 85, 70, 3, 0, 0, 0]));
        fs.writeFileSync(binary, '#!/usr/bin/env node\n' + `
          const path = require('node:path');
          const http = require('node:http');
          const value = (flag) => process.argv[process.argv.indexOf(flag) + 1];
          if (path.basename(value('--model')) !== 'Модель с пробелами.gguf') process.exit(1);
          http.createServer(async (req, res) => {
            if (req.url === '/health') return res.end('{"status":"ok"}');
            if (req.url === '/v1/models') return res.end(JSON.stringify({data:[{id:value('--alias')}]}));
            let data = '';
            for await (const chunk of req) data += chunk;
            if (JSON.parse(data).tools) return res.writeHead(400).end('unexpected tools');
            res.writeHead(200, {'Content-Type':'text/event-stream'});
            res.end('data: ' + JSON.stringify({choices:[{delta:{content:'Ответ GGUF'},finish_reason:'stop'}]}) + String.fromCharCode(10,10) + 'data: [DONE]' + String.fromCharCode(10,10));
          }).listen(Number(value('--port')), value('--host'));
        `, { mode: 0o700 });
        await electron.evaluate(({ dialog }, files) => {
          dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [files.shift()] });
        }, [model, binary]);
        assert.equal((await window.evaluate(() => window.api.invoke('engine:gguf-select'))).ok, true);
        assert.equal((await window.evaluate(() => window.api.invoke('engine:start'))).ok, true);
        const result = await window.evaluate(() => window.api.invoke('chat:send', {
          messages: [{ role: 'user', content: 'Проверка GGUF' }],
        }));
        assert.equal(result.content, 'Ответ GGUF');
        assert.equal((await window.evaluate(() => window.api.invoke('engine:gguf-restore'))).ok, true);
        console.log('PACKAGED GGUF IPC PASS (fixture server)');
      }
      await window.evaluate(() => window.api.invoke('app:quit')).catch(() => {});
    } finally {
      if (child.exitCode === null) {
        const timer = setTimeout(() => child.kill(), 3000);
        try { await once(child, 'exit'); } finally { clearTimeout(timer); }
      }
    }
  })().catch((error) => { console.error(error); process.exitCode = 1; });
}
