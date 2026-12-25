'use strict';
// OpenAI-совместимый клиент llama.cpp (/v1/chat/completions): non-stream + stream.
const http = require('http');
const https = require('https');
const { createHash } = require('node:crypto');
const engineHttp = require('./engine-http');
const net = require('./net');
const { estimateTokens } = require('./compress');
const { providerContext, budgetError } = require('./input-budget');
const ollama = require('./ollama');
const structuredTools = require('./ollama-structured-tools');
const { repeated, createLoopDetector } = require('./generation-loop');

const eng = engineHttp.current;

async function health() {
  const engine = eng();
  try {
    if (ollama.enabled(engine)) return (await ollama.tags(engine)).includes(engine.modelId);
    if (engine.external) return !!(await listModels()).data?.length;
    const r = await engineHttp.get(engine, '/health', 4000);
    return r.status === 200 && r.data?.status === 'ok';
  } catch { return false; }
}

async function listModels() {
  return (await engineHttp.get(eng(), '/v1/models', 8000)).data;
}

function computeTiming(usage, ms) {
  let tokPerSec = null;
  if (usage && usage.completion_tokens && ms > 0) {
    tokPerSec = Math.round((usage.completion_tokens / (ms / 1000)) * 10) / 10;
  }
  return tokPerSec;
}

// Local-only metadata. Do not retain wire IDs, model text, arguments or parser messages.
function toolDiagnostic(body, raw, originalName, slot, finish, reasoningBytes, usage, done) {
  const call = raw?.[slot];
  const fn = call?.function;
  const args = fn?.arguments;
  const name = typeof fn?.name === 'string' && originalName(fn.name);
  return {
    finish:finish == null ? null : ['length','stop','tool_calls','content_filter','function_call'].includes(finish) ? finish : 'other',
    done, maxTokens:body.max_tokens, completionTokens:Number.isSafeInteger(usage?.completion_tokens) ? usage.completion_tokens : undefined,
    thinking:body.chat_template_kwargs?.enable_thinking, reasoningBytes, slots:Array.isArray(raw) ? raw.length : 0,
    slot, fragments:call?.fragments, idPresent:!!call?.id, indexed:call?.indexed,
    tool:body.tools?.some(t=>t.function?.name === name) ? name : undefined,
    format:args == null ? 'missing' : Array.isArray(args) ? 'array' : typeof args,
    bytes:args == null ? 0 : Buffer.byteLength(typeof args === 'string' ? args : JSON.stringify(args)),
  };
}

// Decode once for both transports. A broken sibling invalidates the batch.
function normalizeToolCalls(raw, originalName, streamed = false, fault) {
  if (raw == null || Array.isArray(raw) && !raw.length) return null;
  const reject = reason => { fault.origin = streamed ? 'SSE' : 'HTTP'; fault.reason = reason; return false; };
  if (!Array.isArray(raw) || raw.length > 256) return reject('invalid-batch');
  const ids = new Set();
  const out = [];
  for (const [slot,tc] of raw.entries()) {
    fault.slot = slot;
    if (!tc) return reject('missing-slot');
    const fn = tc.function;
    if (typeof fn?.name !== 'string' || !fn.name.trim() || tc.type && tc.type !== 'function') return reject('invalid-function');
    if (tc.id && (typeof tc.id !== 'string' || ids.has(tc.id))) return reject('invalid-id');
    if (tc.id) ids.add(tc.id);
    const args = require('./structured-response').objectResponse(fn.arguments, fault);
    if (!args) {
      // A transport failure never becomes an empty tool invocation.
      if (streamed) fault.fragments = tc.fragments || 0;
      return reject(fn.arguments == null || fn.arguments === '' ? 'missing-arguments' : 'invalid-object');
    }
    const name = originalName(fn.name);
    require('./tools/contracts').traceArguments(name, args, streamed ? tc.fragments : null);
    out.push({ id: tc.id || null, name, arguments: args });
  }
  return out;
}

function completionRequest(messages, opts, stream) {
  const target = opts.provider;
  const engine = eng();
  const useOllama = !target && ollama.enabled(engine);
  const original = new Map();
  function encode(name) {
    if (!target && !useOllama) return name;
    const wire = 'tool_' + createHash('sha256').update(name).digest('hex').slice(0, 32);
    original.set(wire, name);
    return wire;
  }
  function encodeTool(tool) {
    return { ...tool, function: { ...tool.function, name: encode(tool.function.name) } };
  }
  const body = {
    model: target?.model || opts.model || engine.modelId || undefined,
    messages: target || useOllama ? messages.map((m) => Array.isArray(m.tool_calls)
      ? { ...m, tool_calls: m.tool_calls.map(encodeTool) } : m) : messages,
    stream,
  };
  if (opts.temperature != null) body.temperature = opts.temperature;
  for (const [option, wire] of Object.entries({ topP: 'top_p', frequencyPenalty: 'frequency_penalty', presencePenalty: 'presence_penalty', seed: 'seed' })) {
    if (!target && opts[option] != null && !(option === 'seed' && opts[option] < 0)) body[wire] = opts[option];
  }
  if (!target && !useOllama) {
    for (const [option, wire] of Object.entries({ topK: 'top_k', minP: 'min_p', repeatPenalty: 'repeat_penalty', cachePrompt: 'cache_prompt' })) {
      if (opts[option] != null) body[wire] = opts[option];
    }
    if (opts.templateThinking !== false && ['on', 'off'].includes(opts.thinking)) body.chat_template_kwargs = { enable_thinking: opts.thinking === 'on' };
    if (Number.isSafeInteger(opts.reasoningBudgetTokens) && opts.reasoningBudgetTokens >= 0) {
      body.reasoning_budget_tokens = opts.reasoningBudgetTokens;
    }
  }
  if (useOllama && opts.ollamaThinking) body.reasoning_effort = opts.ollamaThinking;
  if (useOllama && opts.structuredOllama) body.response_format = { type: 'json_object' };
  if (opts.maxTokens != null) body.max_tokens = opts.maxTokens;
  if (opts.stop) body.stop = opts.stop;
  if (opts.tools) body.tools = target || useOllama ? opts.tools.map(encodeTool) : opts.tools;
  if (opts.onCatalog) {
    const { manifest, digest } = require('./tools/contracts');
    const sent = body.tools || [];
    const offered = opts.structuredCatalog || sent.map(t => ({ ...t,
      function: { ...t.function, name: original.get(t.function.name) || t.function.name } }));
    opts.onCatalog({ ...manifest(offered), maxTokens:body.max_tokens, adapter: target ? 'provider' : !useOllama ? 'llama' :
      opts.structuredOllama ? 'ollama-json' : sent.length ? 'ollama-native' : 'ollama-text',
      modelHash: digest(body.model || ''), wireHash: digest(opts.structuredCatalog || sent) });
  }
  if (useOllama && !body.model) throw new Error('Выберите загруженную модель Ollama в настройках');
  if (target && new URL(target.url).hostname === 'api.deepseek.com') body.thinking = { type: 'disabled' };
  return {
    body, originalName: (name) => original.get(name) || name,
    transport: target ? https : http,
    url: target ? target.url + '/chat/completions' : engineHttp.endpoint(engine) + '/v1/chat/completions',
    headers: target ? { Authorization: 'Bearer ' + target.apiKey } : engineHttp.headers(engine),
    route: target ? 'provider' : useOllama ? 'ollama' : 'local-engine',
    errorForStatus: (status, data) => !target && !useOllama && status === 401 ? engineHttp.rejectAuthorization(engine)
      : Object.assign(new Error(`HTTP ${status}: ${target ? 'внешний провайдер' : data}`), { code: 'LLM_HTTP_ERROR', httpStatus: status }),
  };
}

async function rawChatComplete(messages, opts = {}) {
  const { body, originalName, transport, url, headers, route, errorForStatus } = completionRequest(messages, opts, false);
  const payload = JSON.stringify(body);
  const t0 = Date.now();
  const signal = opts.signal || null;

  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      try {
        req.destroy();
      } catch (er) {
        /* ignore */
      }
    };
    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      if (signal) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch (er) {
          /* ignore */
        }
      }
      if (err || (signal && signal.aborted)) {
        // Отмена пользователем — не ошибка (агент проверит signal сам).
        if (signal && signal.aborted) resolve({ content: '', reasoning: '', usage: null, toolCalls: null, aborted: true, timing: { ms: Date.now() - t0, tokPerSec: null } });
        else reject(err);
        return;
      }
      const ms = Date.now() - t0;
      const choice = data.choices && data.choices[0];
      const msg = choice && choice.message ? choice.message : {};
      const content = typeof msg.content === 'string' ? msg.content : '';
      const reasoning = msg.reasoning_content || msg.reasoning || '';
      const usage = data.usage || null;
      const fault = {};
      const parsedCalls = normalizeToolCalls(msg.tool_calls, originalName, false, fault);
      const calls = parsedCalls && ['length','content_filter'].includes(choice?.finish_reason) ? false : parsedCalls;
      const invalid = calls === false || choice?.finish_reason === 'tool_calls' && !calls;
      const {slot,json,position,...issue} = fault;
      resolve({ content, reasoning, usage, ...(invalid && {
        argumentFault:issue.reason ? issue : {origin:'HTTP', reason:calls === false ? 'interrupted' : 'invalid-batch'},
        toolDiagnostic:{...toolDiagnostic(body,msg.tool_calls,originalName,slot,choice?.finish_reason,
          Buffer.byteLength(typeof reasoning === 'string' ? reasoning : ''),usage), json, position},
      }), finishReason: invalid ? 'incomplete-tool-call' : opts.detectRepetition && (repeated(content) || repeated(reasoning) || (Array.isArray(msg.tool_calls) && msg.tool_calls.some((call) => repeated(call?.function?.arguments)))) ? 'repetition' : choice?.finish_reason, timing: { ms, tokPerSec: computeTiming(usage, ms) }, toolCalls: calls || null, raw: data });
    };
    const req = transport.request(
      url,
      {
        method: 'POST',
        ...(opts.provider?.ca ? { ca: opts.provider.ca } : {}),
        headers: Object.assign(
          { 'Content-Type': 'application/json' },
          headers,
          { 'Content-Length': Buffer.byteLength(payload) }
        ),
      },
      (res) => {
        engineHttp.trace('/v1/chat/completions', route, headers, res.statusCode);
        let data = '', received = 0;
        res.setEncoding('utf8');
        res.on('data', (c) => {
          data += c;
          received += Buffer.byteLength(c);
          if (opts.provider && received > 1024 * 1024) req.destroy(new Error('Ответ провайдера слишком большой'));
        });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            finish(errorForStatus(res.statusCode, data.slice(0, 500)));
            return;
          }
          let parsed;
          try {
            parsed = JSON.parse(data);
          } catch (er) {
            finish(new Error('не-JSON ответ сервера'));
            return;
          }
          finish(null, parsed);
        });
        res.on('error', () => finish(new Error('stream error')));
      }
    );
    req.on('error', (e) => {
      // destroy() при abort даёт 'ECONNRESET' — резолвим как отменённый.
      finish(signal && signal.aborted ? null : e);
    });
    req.setTimeout(opts.timeoutMs || 600000, () => req.destroy(new Error('timeout')));
    if (signal) {
      try {
        if (signal.aborted) req.destroy(new Error('aborted'));
        else signal.addEventListener('abort', onAbort);
      } catch (er) {
        /* ignore */
      }
    }
    req.write(payload);
    req.end();
  });
}

function rawChatStream(messages, opts = {}) {
  return new Promise((resolve, reject) => {
    const { body, originalName, transport, url, headers, route, errorForStatus } = completionRequest(messages, opts, true);
    if (!opts.provider && !ollama.enabled(eng()) && typeof opts.thinking === 'boolean') body.thinking = opts.thinking;
    body.stream_options = { include_usage: true };
    if (!opts.provider && !ollama.enabled(eng()) && opts.onWorkspaceMetrics) body.timings_per_token = true;
    const payload = JSON.stringify(body);

    // Один и только один исход (resolve/reject) — защита от двойного
    // завершения и «зависшего» статуса в GUI.
    let settled = false;
    let content = '';
    let reasoning = '';
    let finishReason;
    let usage = null;
    let serverTimings = null;
    let firstTokenAt = null;
    // Накопление tool_calls из дельт (OpenAI-формат: index + фрагменты).
    let toolCallsAcc = null;
    const t0 = Date.now();
    let req = null;
    // Сигнал отмены: принимаем и AbortSignal, и AbortController (в новых
    // Node контроллер уже не наследует EventTarget — listener только на
    // самом сигнале).
    const userSignal = opts.signal?.signal || opts.signal;
    const requestController = new AbortController();
    const abortSignal = userSignal ? AbortSignal.any([userSignal, requestController.signal]) : requestController.signal;
    const detectors = new Map();
    let terminalFrame = false;
    let doneMarker = false;
    let loopChannel;
    let reasoningTimer;
    let connectTimer;
    let totalTimer;
    const cancellationSource = () => userSignal?.reason?.name === 'TimeoutError' ? 'project-deadline' :
      userSignal?.reason?.code === 'STAGE_PAUSE' ? 'stage-pause' :
      userSignal?.reason?.code === 'PROJECT_CONTROL' ? 'project-control' : 'caller';
    const transportError = (code, message, cancelInitiator) => Object.assign(new Error(message), { code, cancelInitiator });
    const abortTransport = (code, message, initiator) => {
      finish(transportError(code, message, initiator));
      req.destroy();
    };
    let reasoningBytes = 0;
    let useful = false;
    let stoppedForReasoning = false;
    const stopReasoning = () => {
      stoppedForReasoning = true;
      requestController.abort();
    };
    const onAbort = () => {
      if (stoppedForReasoning) {
        finish(null, { content: '', reasoning: '', toolCalls: null, finishReason: 'reasoning-limit' });
        req?.destroy();
      } else if (loopChannel) {
        req?.destroy();
        finish(null, { content: '', reasoning: '', toolCalls: null, finishReason: 'repetition', loopChannel });
      } else {
        req?.destroy();
        finish(null, { toolCalls: null, aborted: true, cancelInitiator: cancellationSource() });
      }
    };
    function feed(channel, delta) {
      if (opts.detectRepetition === false || !delta) return false;
      if (!detectors.has(channel)) detectors.set(channel, createLoopDetector());
      if (!detectors.get(channel).add(delta)) return false;
      stopLoop(channel);
      return true;
    }
    function stopLoop(channel) {
      loopChannel = channel;
      requestController.abort();
    }
    let corrupt;
    function rejectFrame(reason,slot) {
      corrupt ??= {reason, slot:Number.isInteger(slot) && slot >= 0 && slot <= 255 ? slot : undefined};
    }
    let decoded = null;
    const finish = (err, extra) => {
      if (settled) return;
      settled = true;
      clearTimeout(reasoningTimer);
      clearTimeout(connectTimer);
      clearTimeout(totalTimer);
      if (abortSignal) {
        try {
          abortSignal.removeEventListener('abort', onAbort);
        } catch (err) {
          /* ignore */
        }
      }

      if (err) reject(err);
      else
        resolve(
          Object.assign(
            {
              content,
              reasoning,
              reasoningBytes,
              usage,
              serverTimings,
              toolCalls: decoded || null,
              finishReason,
              timing: { ms: Date.now() - t0, tokPerSec: computeTiming(usage, Date.now() - t0), ttft: firstTokenAt ? firstTokenAt - t0 : null },
            },
            extra || {}
          )
        );
    };
    const abortedByUser = () => !!userSignal?.aborted;

    req = transport.request(
      url,
      {
        method: 'POST',
        ...(opts.provider?.ca ? { ca: opts.provider.ca } : {}),
        headers: Object.assign(
          { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
          headers,
          { 'Content-Length': Buffer.byteLength(payload) }
        ),
      },
      (res) => {
        engineHttp.trace('/v1/chat/completions', route, headers, res.statusCode);
        if (res.statusCode !== 200) {
          let errd = '';
          res.on('data', (c) => { if (!opts.provider && errd.length < 8192) errd += c.toString().slice(0, 8192 - errd.length); });
          res.on('end', () => finish(errorForStatus(res.statusCode, errd)));
          res.on('error', () => finish(errorForStatus(res.statusCode, '')));
          return;
        }
        let buffer = '';
        const dataLines = [];
        let received = 0;
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          received += Buffer.byteLength(chunk);
          if (settled) return;
          if (received > 4 * 1024 * 1024) {
            req.destroy(new Error('Поток модели превышает 4 МиБ'));
            return;
          }
          buffer += chunk;
          let idx;
          while ((idx = buffer.indexOf('\n')) >= 0) {
            let line = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 1);
            line = line.replace(/\r$/, '');
            // SSE dispatches one event per blank line, not per TCP chunk or data field.
            if (line) {
              if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
              continue;
            }
            if (!dataLines.length) continue;
            const dataStr = dataLines.join('\n').trim();
            dataLines.length = 0;
            if (doneMarker) continue;
            if (!dataStr) continue;
            if (dataStr === '[DONE]') { terminalFrame = doneMarker = true; continue; }
            let evt;
            try { evt = JSON.parse(dataStr); } catch { rejectFrame('invalid-event'); continue; }
            try {
              if (evt.error) {
                const status = evt.error.status ?? evt.error.code;
                finish(Object.assign(new Error(!opts.provider && typeof evt.error.message === 'string'
                  ? evt.error.message.slice(0, 500) : 'Ошибка API при потоковой генерации'), {
                  code: 'LLM_SERVER_ERROR', httpStatus: Number.isInteger(status) && status >= 400 && status <= 599 ? status : undefined,
                }));
                res.destroy();
                return;
              }
              const ch = evt.choices && evt.choices[0];
              const d = ch?.delta ?? ch?.message ?? {};
              // A usage-only tail is legal. A second payload cannot extend a
              // finished choice or replace its length/content_filter verdict.
              if (terminalFrame && (d.tool_calls?.length || d.content || d.reasoning_content ||
                  d.reasoning || ch?.finish_reason && ch.finish_reason !== finishReason)) {
                rejectFrame('payload-after-finish');
                continue;
              }
              if (ch?.finish_reason) { finishReason = ch.finish_reason; terminalFrame = true; }
              if (d.tool_calls?.length && ch?.message && toolCallsAcc && !ch.delta) { rejectFrame('mixed-message-delta'); continue; }
              const rDelta = d.reasoning_content || d.reasoning || '';
              const delta = d.content || '';
              if (delta.trim() || d.tool_calls?.length) {
                useful = true;
                clearTimeout(reasoningTimer);
              }
              if (rDelta) {
                reasoningBytes += Buffer.byteLength(rDelta);
                if (reasoningBytes > (opts.maxReasoningBytes ?? 24576)) { stopReasoning(); return; }
                if (!useful && !reasoningTimer) reasoningTimer = setTimeout(stopReasoning, opts.reasoningIdleMs ?? 45000);
              }
              if (feed('reasoning', rDelta)) return;
              if (rDelta) {
                if (firstTokenAt == null) firstTokenAt = Date.now();
                reasoning += rDelta;
                if (opts.onReasoningDelta) opts.onReasoningDelta(rDelta, reasoning);
              }
              if (feed('content', delta)) return;
              if (delta) {
                if (firstTokenAt == null) firstTokenAt = Date.now();
                content += delta;
                if (opts.onDelta) opts.onDelta(delta, content);
              }
              if (d.tool_calls != null && !Array.isArray(d.tool_calls)) rejectFrame('invalid-batch');
              if (Array.isArray(d.tool_calls)) {
                if (d.tool_calls.length && firstTokenAt == null) firstTokenAt = Date.now();
                for (const [position,t] of d.tool_calls.entries()) {
                  const known = t?.id ? toolCallsAcc?.findIndex(slot => slot?.id === t.id) : -1;
                  // Some endpoints identify parallel calls only by id and send
                  // each delta in its own event. Never append a new id to slot 0.
                  const idx = t?.index ?? (known >= 0 ? known : t?.id && toolCallsAcc?.[position]?.id ? toolCallsAcc.length : position);
                  if (known >= 0 && known !== idx) { rejectFrame('id-index-conflict',idx); continue; }
                  if (t?.index == null && !t?.id && toolCallsAcc?.length > 1 && d.tool_calls.length !== toolCallsAcc.length) {
                    rejectFrame('ambiguous-index',idx); continue;
                  }
                  if (t?.type && t.type !== 'function') { rejectFrame('invalid-function',idx); continue; }
                  if (!t || !Number.isInteger(idx) || idx < 0 || idx > 255) {
                    rejectFrame('invalid-index',idx); continue;
                  }
                  toolCallsAcc ??= [];
                  const slot = toolCallsAcc[idx] ??= { id: null, function: { name: '', arguments: '' } };
                  slot.indexed ||= t.index != null;
                  if (t.id && slot.id && t.id !== slot.id) rejectFrame('index-id-conflict',idx);
                  if (t.id) slot.id = t.id;
                  const fn = t.function;
                  if (!fn) continue;
                  if (fn.name != null && typeof fn.name !== 'string') rejectFrame('invalid-name',idx);
                  else if (fn.name && fn.name !== slot.function.name) slot.function.name += fn.name;
                  if (fn.arguments === undefined || fn.arguments === '') continue;
                  slot.fragments = (slot.fragments || 0) + 1;
                  if (typeof slot.function.arguments !== 'string') { rejectFrame('mixed-argument-format',idx); continue; }
                  if (typeof fn.arguments === 'string') {
                    if (feed('tool:' + idx, fn.arguments)) return;
                    slot.function.arguments += fn.arguments;
                  } else if (fn.arguments && typeof fn.arguments === 'object' && !Array.isArray(fn.arguments) && !slot.function.arguments) {
                    slot.function.arguments = fn.arguments;
                  } else rejectFrame('invalid-argument-format',idx);
                }
              }
              if (evt.usage) usage = evt.usage;
              if (evt.timings) serverTimings = evt.timings;
              if (opts.onWorkspaceMetrics && (rDelta || delta || d.tool_calls?.length || evt.usage || evt.timings)) {
                opts.onWorkspaceMetrics({ usage, serverTimings, timing: {
                  ttft: firstTokenAt == null ? null : firstTokenAt - t0,
                } });
              }
            } catch (error) {
              finish(error, { toolCalls: null });
              req.destroy();
              return;
            }
          }
        });
        res.on('end', () => {
          for (const [channel, detector] of detectors) {
            if (detector.finish()) { stopLoop(channel); return; }
          }
          if (dataLines.length === 1 && dataLines[0].trim() === '[DONE]' && !buffer.trim()) {
            terminalFrame = doneMarker = true;
          } else if (dataLines.length || buffer.trim().startsWith('data:') && buffer.trim() !== 'data: [DONE]') {
            rejectFrame('incomplete-event');
          }
          const fault = {};
          decoded = normalizeToolCalls(toolCallsAcc, originalName, true, fault);
          if (corrupt || decoded && ['length','content_filter'].includes(finishReason) || decoded === false || toolCallsAcc && !terminalFrame || finishReason === 'tool_calls' && !decoded) {
            const {slot,json,position,...issue} = fault;
            finish(null, { toolCalls: null, finishReason: 'incomplete-tool-call',
              toolDiagnostic:{...toolDiagnostic(body,toolCallsAcc,originalName,corrupt ? corrupt.slot : slot,finishReason,reasoningBytes,usage,doneMarker),
                ...(!corrupt && {json,position})},
              argumentFault: corrupt ? {origin:'SSE',reason:corrupt.reason} :
                issue.reason ? issue : {origin:'SSE',reason:!terminalFrame || decoded ? 'interrupted' : 'invalid-batch'} });
          } else if (!terminalFrame) {
            finish(transportError('LLM_STREAM_CLOSED', 'Поток модели завершился без финального события'));
          } else finish(null);
        });
        res.on('error', () => {
          if (!abortedByUser()) finish(transportError('LLM_STREAM_CLOSED', 'Соединение с моделью оборвалось'));
        });
      }
    );
    req.on('error', (e) => {
      if (abortedByUser()) finish(null, { toolCalls: null, aborted: true, cancelInitiator: cancellationSource() });
      else finish(e);
    });
    // Соединение закрылось без 'end': отмена пользователем → мягкое завершение
    // с накопленным текстом; иначе — ошибка (частичный ответ уже в UI).
    req.on('close', () => {
      if (abortedByUser()) finish(null, { toolCalls: null, aborted: true, cancelInitiator: cancellationSource() });
      else finish(transportError('LLM_STREAM_CLOSED', 'Соединение с моделью оборвалось'));
    });
    connectTimer = setTimeout(() => abortTransport('LLM_CONNECT_TIMEOUT', 'Истекло время подключения к модели', 'connect-timeout'), opts.connectTimeoutMs ?? 15000);
    totalTimer = setTimeout(() => abortTransport('LLM_TOTAL_TIMEOUT', 'Истекло общее время генерации', 'total-timeout'), opts.totalTimeoutMs ?? 600000);
    req.once('socket', (socket) => {
      const connected = () => {
        if (settled) return;
        clearTimeout(connectTimer);
        req.setTimeout(opts.idleTimeoutMs ?? opts.timeoutMs ?? 120000,
          () => abortTransport('LLM_IDLE_TIMEOUT', 'Модель перестала передавать данные', 'idle-timeout'));
      };
      if (socket.connecting) socket.once(transport === https ? 'secureConnect' : 'connect', connected);
      else connected();
    });
    if (abortSignal) {
      try {
        if (abortSignal.aborted) { onAbort(); return; }
        else abortSignal.addEventListener('abort', onAbort);
      } catch (err) {
        /* ignore */
      }
    }
    req.write(payload);
    req.end();
  });
}

function textHistory(messages, stripImages) {
  return messages.filter((message) => message.role !== 'tool').map(({ tool_calls, ...message }) => {
    if (!stripImages || !Array.isArray(message.content)) return message;
    return { ...message, content: message.content.filter((part) => part?.type === 'text').map((part) => part.text).join('\n') };
  });
}

function unsupportedCapability(error) {
  const match = /^HTTP 400:.*?(?:does not support|doesn't support|not support)\s+(tools?|thinking|vision|images?)/is.exec(error.message);
  if (!match) return null;
  const value = match[1].toLowerCase();
  return value === 'tool' ? 'tools' : value.startsWith('image') ? 'vision' : value;
}

async function withOllama(send, messages, options) {
  const config = eng();
  if (options.provider || !ollama.enabled(config)) return send(messages, options);
  const model = options.model || config.modelId;
  let caps = await ollama.capabilities(config, model);
  const requested = options.tools?.length ? options.tools : undefined;
  const retried = new Set();
  for (;;) {
    const native = !!requested && caps?.tools === true;
    const structured = !!requested && !native && config.structuredTools === true;
    if (requested && options.requireTools && !native && !structured) {
      throw Object.assign(new Error('Для этапа нужны инструменты. Выберите совместимую модель или включите структурированный JSON.'), { code: 'TOOLS_UNSUPPORTED' });
    }
    const wire = !native && !structured ? textHistory(messages, caps?.vision !== true) :
      caps?.vision === true ? messages : messages.map((message) => Array.isArray(message.content) ?
        { ...message, content: message.content.filter((part) => part?.type === 'text').map((part) => part.text).join('\n') } : message);
    const prepared = structured ? structuredTools.prepare(wire, requested) : null;
    if (prepared) await checkInput(prepared.messages, { ...options, tools: undefined });
    const thinking = caps?.thinking === true && ['on', 'off'].includes(options.thinking)
      ? (options.thinking === 'off' ? 'none' : 'medium') : null;
    try {
      const result = await send(prepared?.messages || wire, { ...options, model,
        tools: native ? requested : undefined, ollamaThinking: thinking,
        structuredOllama: structured,
        structuredCatalog: prepared?.available.map(fn => ({ type: 'function', function: fn })), ...(structured ? { onDelta: undefined } : {}) });
      if (!structured) return result;
      if (result.aborted || ['length', 'repetition', 'reasoning-limit'].includes(result.finishReason)) return { ...result, structuredOutput:true, content: '', toolCalls: null };
      const parsed = structuredTools.parse(result.content, prepared.available);
      if (parsed.content) options.onDelta?.(parsed.content, parsed.content);
      return { ...result, ...parsed, finishReason: parsed.toolCalls ? 'tool_calls' : result.finishReason };
    } catch (error) {
      const channel = unsupportedCapability(error);
      if (!channel || retried.has(channel) || options.signal?.aborted || caps?.[channel] !== true) throw error;
      retried.add(channel);
      ollama.rejectCapability(config, model, channel, caps);
      caps = { ...caps, [channel]: false };
    }
  }
}

async function checkInput(messages, opts = {}) {
  const engine = eng();
  const provider = opts.provider;
  const capacity = provider ? providerContext(provider) : engine.contextSize || 32768;
  const budget = provider ? Math.min(opts.contextBudget || capacity, capacity) : opts.contextBudget || capacity;
  const reserve = Math.max(opts.reserveTokens || 0, opts.maxTokens || 0) || Math.min(8192, Math.floor(budget / 2));
  const limit = Math.max(0, budget - reserve);
  const tools = opts.tools?.length ? [{ role: 'system', content: JSON.stringify(opts.tools) }] : [];
  let used = estimateTokens([...messages, ...tools]);
  if (!provider && !engine.external && !ollama.enabled(engine) && used > Math.min(12000, limit * .75) &&
      messages.every(({ content }) => typeof content === 'string')) {
    // Older llama.cpp servers may lack these endpoints. Keep the estimate in that case.
    const options = { headers: engineHttp.headers(engine), timeoutMs: 3000, signal: opts.signal, maxBytes: 16 * 1024 * 1024 };
    try {
      const template = await net.httpJson('POST', engineHttp.endpoint(engine) + '/apply-template', {
        ...options, body: { messages, tools: opts.tools, chat_template_kwargs: opts.templateThinking !== false && ['on', 'off'].includes(opts.thinking) ?
          { enable_thinking: opts.thinking === 'on' } : undefined },
      });
      if (template.status === 200 && typeof template.data?.prompt === 'string') {
        const tokenizer = await net.httpJson('POST', engineHttp.endpoint(engine) + '/tokenize', {
          ...options, body: { content: template.data.prompt, add_special: false, parse_special: true },
        });
        if (tokenizer.status === 200 && Array.isArray(tokenizer.data?.tokens)) used = tokenizer.data.tokens.length;
      }
    } catch { /* Optional tokenizer; generation still uses the normal authenticated API. */ }
  }
  (opts.signal?.signal || opts.signal)?.throwIfAborted?.();
  if (!opts.adaptive) {
    if (used > limit) throw budgetError(used,limit);
    return;
  }
  const allocation = require('./generation').allocate({budget,output:opts.maxTokens},
    {input:used,requested:opts.maxTokens});
  if (allocation.output < Math.min(opts.maxTokens,256)) throw budgetError(used,limit);
  opts.maxTokens = opts.reserveTokens = allocation.output;
  if (opts.reasoningBudgetTokens) opts.reasoningBudgetTokens = Math.min(opts.reasoningBudgetTokens,Math.floor(opts.maxTokens/3));
  opts.onAllocation?.(opts.maxTokens,opts.reasoningBudgetTokens);
  const caps = {...opts.budgetCaps,context:budget-used};
  opts.generationBudget = {...allocation,caps,ceiling:Math.min(...Object.values(caps))};
}

async function chatComplete(messages, opts = {}) {
  if (opts.adaptive) opts = {...opts};
  await checkInput(messages, opts);
  const result = await withOllama(rawChatComplete, messages, opts);
  if (opts.adaptive) Object.assign(result,{allocatedOutput:opts.maxTokens,generationBudget:opts.generationBudget});
  return result;
}

async function chatStream(messages, opts = {}) {
  if (opts.adaptive) opts = {...opts};
  await checkInput(messages, opts);
  const result = await withOllama(rawChatStream, messages, opts);
  if (opts.adaptive) Object.assign(result,{allocatedOutput:opts.maxTokens,generationBudget:opts.generationBudget});
  return result;
}

module.exports = { health, listModels, chatComplete, chatStream };
