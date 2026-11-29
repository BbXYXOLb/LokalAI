'use strict';
// Тесты исправлений чата:
// 1) State-машина хода (core/chat-turn): максимум один активный ход и один
//    ответный элемент; поздние дельты после завершения не дублируют ответ;
//    done/stop/fail идемпотентны; статус корректно сбрасывается.
// 2) llm.chatStream: промис завершается ровно один раз — при штатном
//    окончании, при отмене (AbortController) и при обрыве соединения.
const http = require('http');
const assert = require('assert');
const config = require('../core/config');
const { createChatTurnManager } = require('../core/chat-turn');
const llm = require('../core/llm');

let pass = 0;
function ok(cond, msg) {
  if (!cond) {
    console.error('FAIL:', msg);
    process.exit(1);
  }
  pass++;
  console.log('ok -', msg);
}

function withTimeout(p, ms, label) {
  return Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error('timeout: ' + label)), ms)),
  ]);
}

function sse(res, evt) {
  res.write('data: ' + JSON.stringify(evt) + '\n\n');
}

function startSseServer(port, behavior) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (req.url === '/v1/chat/completions') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => behavior(res, body));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    srv.listen(port, '127.0.0.1', () => resolve(srv));
  });
}

// --- тесты state-машины (синхронные) ------------------------------------
function testTurnMachine() {
  const mgr = createChatTurnManager();
  ok(!mgr.isActive(), 'начальный статус: нет активного хода');
  ok(mgr.status() === 'idle', 'статус idle');

  // 1) штатный ход: reasoning -> streaming -> done
  mgr.start('привет');
  ok(mgr.isActive() && mgr.status() === 'reasoning', 'после start: reasoning');
  ok(mgr.reasoningDelta('думаю...') === true, 'reasoning дельта принята');
  ok(mgr.assistantDelta('Пр') === true, 'первый токен ответа: streaming');
  ok(mgr.status() === 'streaming', 'статус streaming');
  mgr.assistantDelta('ивет!');
  ok(mgr.activeTurn().assistant === 'Привет!', 'текст накопился без дублей');
  ok(mgr.done({ usage: { prompt_tokens: 1, completion_tokens: 2 }, timing: { ms: 10 } }) === true, 'done принят');
  const fin = mgr.finalize();
  ok(mgr.status() === 'idle', 'после finalize: статус idle (не «Генерация...»)');
  ok(fin && fin.phase === 'done' && fin.assistant === 'Привет!', 'ход в истории, один ответ');
  ok(mgr.history().length === 1, 'в истории ровно 1 ход');

  // 2) поздние события после завершения — идемпотентны
  ok(mgr.assistantDelta('дубль') === false, 'поздняя дельта после finalize проигнорирована');
  ok(mgr.done({}) === false, 'повторный done — no-op');
  ok(mgr.stop() === false, 'повторный stop — no-op');
  ok(mgr.history().length === 1, 'дублирование хода не произошло');
  ok(mgr.history()[0].assistant === 'Привет!', 'текст ответа не изменился поздними событиями');

  // 3) ошибка
  mgr.start('вопрос 2');
  mgr.assistantDelta('част');
  ok(mgr.fail('network error') === true, 'fail принят');
  const f2 = mgr.finalize();
  ok(f2.phase === 'error' && f2.error === 'network error', 'ход помечен ошибкой');
  ok(mgr.status() === 'idle', 'статус сброшен после ошибки');

  // 4) отмена с частичным ответом
  mgr.start('вопрос 3');
  mgr.assistantDelta('частичный ответ');
  mgr.stop();
  const f3 = mgr.finalize();
  ok(f3.phase === 'done' && f3.error === 'stopped' && f3.assistant === 'частичный ответ', 'отмена: частичный ответ сохранён');

  // 5) отмена без ответа (только reasoning)
  mgr.start('вопрос 4');
  mgr.reasoningDelta('...');
  mgr.stop();
  const f4 = mgr.finalize();
  ok(f4.phase === 'error' && f4.error === 'aborted', 'отмена без токенов ответа');

  // 6) два одновременных активных хода невозможны
  mgr.start('A');
  mgr.assistantDelta('a1');
  mgr.start('B'); // должен завершить A
  const st = mgr._state();
  ok(st.active !== null && st.active.user === 'B', 'активен только ход B');
  const aTurn = st.history[st.history.length - 1];
  ok(aTurn.user === 'A' && aTurn.assistant === 'a1', 'ход A сохранён в истории');

  // 7) обрезка истории (maxTurns)
  const mgr2 = createChatTurnManager({ maxTurns: 3 });
  for (let i = 0; i < 5; i++) {
    mgr2.start('t' + i);
    mgr2.finalize();
  }
  ok(mgr2.history().length === 3, 'история обрезается до maxTurns');

  // 8) resumable: «максимум шагов агента» -> continue_()
  const mgr3 = createChatTurnManager();
  mgr3.start('задача');
  mgr3.assistantDelta('частичный прогресс');
  ok(mgr3.fail('максимум шагов агента', { resumable: true }) === true, 'fail с resumable принят');
  const f8 = mgr3.finalize();
  ok(f8.resumable === true, 'в finalize виден resumable');
  ok(mgr3.continue_() === true, 'continue_ стартовал повторный ход');
  ok(mgr3.isActive() === true, 'повторный ход активен');
  const cont = mgr3.activeTurn();
  ok(cont.resumed != null && cont.user === 'задача', 'повторный ход помечен resumed, пользователь не повторяется');
  ok(mgr3.continue_() === false, 'continue_ во время активного хода — no-op');
  mgr3.assistantDelta('продолжил');
  mgr3.done({ usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  const f9 = mgr3.finalize();
  ok(f9.phase === 'done' && f9.assistant === 'продолжил', 'повторный ход завершился');
  ok(f9.resumable === false, 'повторный ход сам не resumable');
  ok(mgr3.continue_() === false, 'continue_ после завершения повторного хода — no-op');

  // 9) resumable через done() + каждый ход продолжается один раз
  const mgr4 = createChatTurnManager();
  mgr4.start('x');
  mgr4.done({ ok: false, resumable: true });
  mgr4.finalize();
  ok(mgr4.continue_() === true, 'continue_ после done(resumable) работает');
  const st4 = mgr4._state();
  ok(st4.history[st4.history.length - 1].resumable === false, 'предыдущий ход больше не resumable (один раз)');
  mgr4.fail('стоп');
  mgr4.finalize();
  ok(mgr4.continue_() === false, 'повторное continue_ того же хода — no-op');

  // 10) fail без result -> не resumable
  const mgr5 = createChatTurnManager();
  mgr5.start('y');
  mgr5.fail('обычная ошибка');
  const f10 = mgr5.finalize();
  ok(f10.resumable === false, 'fail без result: resumable = false');
  ok(mgr5.continue_() === false, 'continue_ не-resumable хода — no-op');
}

// --- тесты llm.chatStream (async) ---------------------------------------
async function testChatStream() {
  const PORT = 9941;
  const cfg = config.getConfig();
  const saved = { host: cfg.engine.host, port: cfg.engine.port, apiKey: cfg.engine.apiKey };
  cfg.engine.host = '127.0.0.1';
  cfg.engine.port = PORT;
  cfg.engine.apiKey = 'test-key';

  // 1) штатный стрим: reasoning + content + usage + [DONE]
  const srv1 = await startSseServer(PORT, (res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.writeHead(200);
    sse(res, { choices: [{ delta: { reasoning_content: 'думаю ' } }] });
    sse(res, { choices: [{ delta: { content: 'Прив' } }] });
    sse(res, { choices: [{ delta: { content: 'ет' } }] });
    sse(res, { choices: [{ delta: {} }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
    res.write('data: [DONE]\n\n');
    res.end();
  });
  try {
    let deltas = 0;
    let reasons = 0;
    let settleCount = 0;
    const p = llm.chatStream([{ role: 'user', content: 'hi' }], {
      onDelta: () => deltas++,
      onReasoningDelta: () => reasons++,
      timeoutMs: 5000,
    });
    const out = await withTimeout(p, 5000, 'chatStream normal');
    assert.strictEqual(out.content, 'Привет');
    assert.strictEqual(out.reasoning, 'думаю ');
    assert.ok(out.usage && out.usage.total_tokens === 7, 'usage получен');
    assert.strictEqual(deltas, 2, 'дельты контента = 2');
    assert.strictEqual(reasons, 1, 'дельта reasoning = 1');
    p.then(
      () => settleCount++,
      () => settleCount++
    );
    await new Promise((r) => setTimeout(r, 50));
    ok(settleCount === 1, 'промис завершён ровно один раз');
    ok(true, 'штатный стрим: контент/reasoning/usage корректны');
  } finally {
    await new Promise((r) => srv1.close(r));
  }

  // 2) отмена: сервер держит поток открытым
  const srv2 = await startSseServer(PORT, (res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.writeHead(200);
    sse(res, { choices: [{ delta: { content: 'ча' } }] });
    // дальше — тишина (сервер «думает» бесконечно)
  });
  try {
    const ac = new AbortController();
    const p = llm.chatStream([{ role: 'user', content: 'hi' }], { signal: ac, timeoutMs: 10000 });
    await new Promise((r) => setTimeout(r, 300)); // дождаться первой дельты
    ac.abort();
    const out = await withTimeout(p, 4000, 'chatStream abort');
    ok(out.aborted === true, 'отмена: промис разрешился с aborted=true');
    ok(out.content === 'ча', 'отмена: частичный контент сохранён');
  } finally {
    await new Promise((r) => srv2.close(r));
  }

  // 3) обрыв соединения посреди стрима — промис не виснет
  const srv3 = await startSseServer(PORT, (res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.writeHead(200);
    sse(res, { choices: [{ delta: { content: 'ча' } }] });
    setTimeout(() => {
      try {
        res.destroy();
      } catch (e) {
        /* ignore */
      }
    }, 150);
  });
  try {
    let settled = false;
    await llm
      .chatStream([{ role: 'user', content: 'hi' }], { timeoutMs: 8000 })
      .then(() => {
        settled = true;
      })
      .catch(() => {
        settled = true;
      });
    ok(settled, 'обрыв потока: промис завершён (статус не зависает)');
  } finally {
    await new Promise((r) => srv3.close(r));
  }

  cfg.engine.host = saved.host;
  cfg.engine.port = saved.port;
  cfg.engine.apiKey = saved.apiKey;
}

testTurnMachine();
testChatStream()
  .then(() => {
    console.log(`chat-turn-mock: PASS (${pass} проверок)`);
    process.exit(0);
  })
  .catch((e) => {
    console.error('FAIL (async):', e && e.message);
    process.exit(1);
  });