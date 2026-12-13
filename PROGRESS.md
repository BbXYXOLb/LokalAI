# PROGRESS — LokalAI
Журнал работ и точка возобновления (пере-читай после потери контекста/перезапуска).

## Фазы
- [x] Phase 0 — Разведка окружения
- [x] Phase 1 — Фундамент (engine, monitor, llm, CLI)
- [x] Phase 1.5 — Supervisor (watchdog) + mock-тесты жизненного цикла
- [x] Phase 2 — GUI (Electron) + чат + трей + ярлык
- [x] Phase 3 — Память/история/задачи (SQLite) + loop-guard
- [x] Phase 4 — Инструменты (fs/terminal/browser/MCP/project/web) + агентный цикл
- [ ] Phase 5 — Безопасность/подтверждения, изоляция, electron-builder, дашборд  ← ТЕКУЩАЯ
- [x] Telegram Remote Assistant — worker, безопасность, GUI-панель,
      автозапуск Windows, 18/18 mock-тестов PASS (раздел «Telegram» ниже)

## Факты окружения (Phase 0)
- Корень проекта: `D:\LokalAI` (Git, ветка main). Node: **portable** в `runtime/node` (без админ-прав).
- GPU: RTX 5070 Ti 16 Гб, драйвер 610.88, CUDA UMD 13.3. При загрузке модель занимает ~12 Гб VRAM.
- WSL2: дистрибутивы `docker-desktop` (default) и `Ubuntu-24.04`. Для модели: `wsl -d Ubuntu-24.04 -- ...`,
  пользователь `grigory`, HOME `/home/grigory`.
- llama-server: API `http://127.0.0.1:8003`, ключ `llamacpp`, модель
  `huihui-qwen3.8-27b-abliterated-gsq-rco-iq3-s`, `n_ctx=131072`, квант `IQ3_S 3.4375 bpw`,
  запускается с `--metrics`. `GET /health` → ok (без ключа).
- Скрипт запуска: `/home/grigory/ai-build/recipes-qwen3.8-27b-5070ti/pi2-llama-server`
  (export `PI2_LLAMA_SERVER_BIN` / `PI2_LLAMA_MODEL` / `PI2_DRAFT_VOCAB` / `PI2_CTX`,
  затем `exec llama-server`).
- Бинарник: `/home/grigory/ai-build/llama.cpp/build/bin/llama-server` (+ libggml/libllama .so).
- Модель: `/mnt/d/AI-Models/huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF/Huihui-Qwen3.8-27B-abliterated-GSQ-RCO-IQ3_S-mtp.gguf` (11.56 Гб).
- MTP-словарь: `/home/grigory/ai-build/recipes-qwen3.8-27b-5070ti/draft-vocab-generic.txt`.
- winget 1.29.380, Python 3.13.5 (Windows), Git 2.53.0.

## Сделано
### Phase 0
- [x] Инвентаризация D:\LokalAI (был пуст), проверка GPU/WSL/API, чтение скрипта запуска.

### Phase 1 (завершена)
- [x] Каркас: каталоги, `.gitignore`, `README.md`, `ARCHITECTURE.md`, `PROGRESS.md`,
      `config/config.json`, `package.json`.
- [x] Portable Node.js в `runtime/node`.
- [x] `core/config.js` — загрузка/валидация `config/config.json`.
- [x] `core/engine.js` — start/stop/status llama-server через WSL.
- [x] `core/monitor.js` — VRAM/temp/util (nvidia-smi) + ctx/tok-s (metrics/стрим).
- [x] `core/llm.js` — OpenAI-совместимый клиент (chat, стриминг).
- [x] `core/engine-cli.js`, `core/llm-cli.js` — проверка без GUI.
- [x] Первый коммит (`f4b5c26`).

### Phase 1.5 — Supervisor (завершена)
- [x] `core/engine.js` — рефакторинг: режимы `wsl` (реальный сервер) и `local`
      (команда из проекта, state в `data/engine-state.json`).
- [x] `core/supervisor.js` + `core/supervisor-cli.js` — watchdog: desired on/off,
      автоперезапуск при падении, backoff после 10 перезапусков, managed-флаг
      (не трогает чужой работающий сервер), `data/supervisor.log`.
- [x] `tools/mock-server.js` — OpenAI-совместимый mock llama-server (с логом
      событий `data/mock-server-events.jsonl`).
- [x] `tests/lifecycle-mock.js` — PASS (start/status/stop/restart, pid жив/мёртв,
      реальный сервер не тронут).
- [x] `tests/supervisor-mock.js` — PASS (детект краха → автоперезапуск → stop).
- [x] Правило: реальный server не останавливается без подтверждения;
      тесты остановки — только через mock.

### Phase 2 — GUI (Electron) (завершена)
- [x] Electron 45.5.0 установлен локально (`node_modules`, portable).
- [x] `main/main.js` — main-процесс: окно, трей, IPC
      (`engine:status/start/stop`, `chat:send` со стримингом, `chat:abort`,
      `emergency:stop`, `app:quit`, `win:minimize/close`), monitor-tick раз в
      секунду (без наложения тиков, меню трее обновляется только при смене
      статуса), автозапуск движка по `config.engine.autoStart`.
- [x] `main/preload.js` — безопасный мост `window.api` (whitelist invoke/send/on).
- [x] `renderer/` (index.html, app.js, styles.css) — чат со стримингом, стоп,
      экстренный стоп + дашборд (VRAM/температура/утил./питание, состояние
      движка, загрузка/выгрузка модели).
- [x] Поддержка reasoning-моделей (thinking): `core/llm.js` парсит
      `reasoning_content` (SSE `onReasoningDelta`, `reasoning` в результате),
      `stream_options.include_usage` (ток/с в GUI), канал `chat:reasoning`,
      блок «размышление» в чате; `llm-cli` печатает REASONING.
- [x] Тесты: `tests/run-all.js` (агрегатор mock-тестов, `npm test`),
      `--smoke-test` и `--chat-smoke` в `main.js` (полный путь
      renderer → IPC → llm.chatStream → реальный сервер; PASS).
- [x] `launcher/LokalAI.bat` (скрытая консоль) и `launcher/install-shortcut.ps1`
      (ярлык на рабочем столе; файл в UTF-8 с BOM — иначе PS 5.1 рвёт кириллицу).
- [x] Баг chat-smoke: модель reasoning-типа — «размышление» съедает
      `max_tokens` (16), из-за чего content приходил пустым. Smoke использует
      `maxTokens: 512`; чат в GUI шлёт `maxTokens: 4096`.

### Phase 3 — Память/история/задачи (SQLite) + loop-guard (завершена)
- [x] `core/db.js` — SQLite на `node:sqlite` (встроенный в Node ≥ 22, без
      нативных зависимостей): таблицы conversations/messages/memory/tasks,
      WAL, миграция (колонка summary), каскадное удаление диалога,
      `searchMemory`, `listPending` (задачи pending+in_progress).
- [x] `core/chat-turn.js` — чистая state-машина хода чата
      (reasoning → streaming → done/error): не более одного активного хода
      и одного ответа, идемпотентные терминальные события, поздние дельты
      игнорируются, stop сохраняет частичный ответ (флаг aborted), история
      ходов ограничена maxTurns, промис хода завершается ровно один раз.
- [x] `core/compress.js` — сжатие контекста: оценка токенов
      (~3 символа = 1 токен), суммаризация старых сообщений основной
      моделью (summarizer injectable), fallback hardTrim (head + последние
      keepRecent), `planSplit` и промт суммаризации. Инвариант: исходное
      user-сообщение защищено (`leadUser`) и не сжимается — иначе в истории
      агентного цикла, где user-запрос единственный, запрос к модели терял
      user-сообщение (Qwen3/Jinja: «No user query found in messages»).
- [x] `core/loop-guard.js` — защита агентного цикла: sha1-хэш действия
      (порядок ключей аргументов не влияет), лимит повторов одного
      действия (жёсткий), сигнал «повторный результат» (мягкий), maxLoops,
      reset, статистика.
- [x] `main/main.js` — IPC: `conversations:new/open/list/delete/title`,
      `memory:list/add/delete`, `tasks:list/create/update/delete`,
      `loop:check`, `compression:status`; `chat:send`/`chat:abort` через
      chat-turn + compress; автозаголовок диалога из первого вопроса
      (≤40 символов, пробелы нормализованы); assistant-ответы пишутся в
      SQLite (usage, meta.aborted); незавершённые задачи восстанавливаются
      в UI после перезапуска.
- [x] `renderer/` — список диалогов (создание/переключение/удаление; при
      удалении текущего current переключается на следующий), задачи
      (pending/in_progress/done, удаление), память (добавление/поиск/
      удаление), `window.send()` ждёт полного завершения хода (используется
      headless-проверкой), CSP `default-src/style-src/script-src 'self'`.
- [x] Тесты (mock, реальный сервер не трогают): `tests/chat-turn-mock.js`
      (29 проверок), `tests/compress-mock.js` (30, включая инвариант
      user-запроса для Jinja), `tests/db-mock.js` (28,
      включая переживание перезапуска и миграцию старых БД),
      `tests/loop-guard-mock.js` (17). RUN-ALL PASS (6 тестов).
- [x] Headless UI-проверка (нужен движок с загруженной моделью):
  - `electron . --ui-verify` — полный цикл живого UI: sidebar, создание
    диалога кнопкой, задачи (создание → done → удаление + бейджи), память
    (DOM + SQLite + удаление), чат-стриминг (chat:delta), ровно один
    ответ, автозаголовок в sidebar, история в SQLite, статус сжатия по
    IPC, стоп (статус «Остановлено», дублей ответа нет, кнопка отправки
    снова активна), переключение на историю другого диалога, удаление
    диалога (current переключается), ошибок консоли renderer нет.
    **UI-VERIFY OK (30 checks)**.
  - `electron . --ui-verify-restore` — читает
    `data/ui-verify-restore.json` (записывается `--ui-verify`), проверяет,
    что после перезапуска из SQLite восстановлены диалог, заголовок и все
    4 сообщения (включая обрванный ответ с meta.aborted), затем удаляет
    тестовый диалог и файл. **UI-RESTORE OK**.
  - Надёжность прогона: `uvFinish` (закрытие окна + `uiStoreClose` до
    `app.exit` — app.exit не вызывает will-quit), `did-fail-load` → чистый
    FAIL, глобальный таймаут 240 с, шаг 0 — очистка тестовых остатков
    ранее прерванных прогонов (memory/задачи/диалоги с тестовым
    заголовком), удаление памяти идемпотентно (удаляются все строки
    `UV_MEM`, а не первая).
  - Найденные и исправленные баги: нехватка закрывающей `)` в выражениях
    `uvWait` (memory found/deleted, заголовок диалога) — проверки падали
    с Uncaught SyntaxError; инлайновый `style="flex:1"` в index.html
    нарушал CSP `style-src 'self'` — заменён классом `.spacer`.

### Phase 4 — Инструменты + агентный цикл (завершена)
- [x] `core/tools/registry.js` — реестр: валидация аргументов по
      JSON-Schema, `call()` без исключений (`{ok,result}|{ok:false,error}`),
      `openai()` для function calling, `close()`.
- [x] `core/tools/fs.js` — read/list/write/mkdir/move/delete (песочница
      `data/projects` + `allowedReadPaths`/`allowedWritePaths`, обрезка
      результата по `maxToolResultChars`).
- [x] `core/tools/terminal.js` — run(cmd, shell=win|linux, cwd)
      (child_process, timeout, `blockedCommandPatterns`, обрезка вывода).
- [x] `core/tools/browser.js` — open/goto/click/type/fill/screenshot/eval;
      адаптер браузера инжектится (`createBrowserAdapter`), реальный
      playwright — опциональный require (не падает без пакета).
- [x] `core/tools/mcp.js` — собственный MCP-клиент (JSON-RPC 2.0:
      newline-JSON stdio / http POST): initialize → tools/list →
      tools/call; инструменты `mcp__<сервер>__<имя>`; сбой одного
      сервера не роняет остальных (`addMcpTools` возвращает close()).
- [x] `core/tools/project.js` — create/run/test (npm/python) в
      `data/projects`; create — строгий safe-name, run/test — проверка,
      что каталог существует и внутри песочницы (без strict-валидации
      имени).
- [x] `core/tools/index.js` — `buildTools(cfg)` (синхронно: fs/terminal/
      browser/project) + `addMcpTools` (MCP из `config.mcp.servers`);
      `registry.close()` закрывает и браузер.
- [x] `core/agent.js` — агентный цикл: LLM (tool_calls) → registry.call
      → loop-guard → tool-сообщение → повтор; stop-причины: done,
      max-steps, aborted (AbortController), same-action-repeated,
      max-loops, llm-error; usage суммируется по всем вызовам; шаги
      через onStep; `maxSameResultRepeats` — мягкая аннотация
      `[loop-guard: …]` в tool-сообщении; при max-steps возвращается
      последний текст модели (частичный результат).
- [x] `main/main.js` — `initTools()` в `whenReady` (buildTools +
      addMcpTools, ошибка → registry=null), `closeTools()` в
      `will-quit` (MCP + registry.close(), rejection-safe). `chat:send`:
      если `agent.enabled !== false` и registry собран — агентный путь
      (prompt/history отделяются, `signal: controller.signal`, onStep →
      IPC `chat:step`), иначе обычный `llm.chatStream` (fallback).
      Финальный ответ агента — одним `chat:delta` (без дублей); assistant
      сохраняется в SQLite с `meta.kind='agent'` (reason, llmCalls,
      steps); abort остаётся reason, а не ошибкой LLM.
- [x] `main/preload.js` — `chat:step` в whitelist каналов `on`.
- [x] `renderer/app.js` — обработчик `chat:step` (строка состояния:
      «Инструмент N: имя…»), `metaFor` показывает число вызовов
      инструментов в итоговой строке (плюрализация).
- [x] Тесты: `tests/agent-mock.js` (15 сценариев: happy path, history,
      ошибки инструментов/LLM, truncation, loop-guard hard/soft,
      maxAgentSteps, abort до/посреди, сжатие внутри цикла — hardTrim
      fallback и сохранение user-запроса для Jinja), `tests/tools-mock.js`
      (registry + fs/terminal/browser/project, фейковый браузер-адаптер),
      `tests/mcp-mock.js` (stdio-сервер-заглушка, http, addMcpTools).
      **RUN-ALL PASS (9 тестов)**.
- [x] Исправления в tools: `browser.goto` возвращал референс функции
      адаптера вместо вызова; `project.run/test` теперь принимают
      существующие каталоги без strict-safe-name.
- [x] Live-проверка с реальной моделью (нужен движок с загруженной
      моделью; реальный llama-server НЕ останавливается):
   - `electron . --agent-verify` — живой агентный цикл через UI:
     S1 fs (write+read, песочница, OK-42), S2 terminal (token в выводе),
     S3 browser (example.com, goto+eval), S4 многошаговая (3 инструмента
     в одном ходу), S5 экстренный стоп (aborted, meta в SQLite),
     S6 история действий (агентные ходы + шаги инструментов в SQLite),
     S7 loop-guard (повторяющиеся вызовы остановлены:
     reason=same-action-repeated), S8 сжатие контекста (сводка в
     SQLite, ход после сжатия помнит факты из сжатой части),
     S9 завершение (браузер закрыт, restore-файл, ошибок renderer нет).
     **AGENT-VERIFY OK (44 checks)**.
   - `electron . --agent-verify-restore` — сразу после (файл-снапшот
     `data/agent-verify-restore.json` ещё на месте): диалоги, заголовки,
     все агентные ходы, aborted-ход, loop-guard-ход, шаги инструментов,
     token-сообщения, сводка сжатия, файл песочницы восстановлены.
     **AGENT-RESTORE OK (12 checks)**.
   - Баги, найденные live-прогоном и исправленные:
     (1) tool-call-история агента — flat-формат отклонялся llama.cpp
     (HTTP 500 «Missing tool call type»); теперь OpenAI-формат:
     assistant `tool_calls: [{ id, type: 'function', function: { name,
     arguments } }]`, tool-сообщения — `tool_call_id` + строковый
     content;
     (2) второе `system`-сообщение (сводка сжатия) роняло Jinja-шаблон
     («System message must be at the beginning»): `core/compress.js`
     добавляет сводку в СУЩЕСТВУЮЩЕЕ ведущее system, а `core/agent.js`
     сливает ведущие system-сообщения history в своё ведущее system;
     (3) результат хода для headless-проверки ловится на main-стороне
     (`lastChatResult` в обёртке `chatSendHandler`) — `window.api` в
     contextBridge не перезаписывается из renderer;
     (4) S7-промпт детерминизирован (требует 5 повторов команды —
     guard гарантированно срабатывает на 4-м, не зависит от
     «настроения» модели).

### Веб-инструменты web.search / web.read (завершено)
- [x] `core/tools/web.js` — web.search: DuckDuckGo html-версия
      (`html.duckduckgo.com`, парсинг `result__a`/`result__snippet`,
      декодирование `uddg`-редиректов, при 202 — warmup + повтор);
      fallback — Bing (оборонительный парсер: блоки `b_algo`, иначе
      любые внешние `h2>a`; внутренние ссылки bing/microsoft
      отброшены); дедупликация по URL, `maxResults` 1–20, таймаут на
      движок, ошибки на русском. web.read: HTML→текст (вырезаются
      script/style/head/nav/footer/aside, br/абзацы → переводы строк),
      title, обрезка до `maxChars`, обёртка `<<<DATA ... DATA>>>`
      (ARCHITECTURE §7: данные, а не инструкции). HTML-сущности:
      именованные + численные (`&#x27;`, `&#39;`, `&#8217;`…),
      `&amp;` декодируется последним (не раздвоивается).
- [x] `config/config.json` — блок `web: { enabled, timeoutMs, maxResults }`.
- [x] `core/tools/index.js` — `buildTools` регистрирует web-инструменты
      (выключаются `web.enabled=false`) вместе с остальными.
- [x] `tests/web-mock.js` — локальный HTTP mock (`http.createServer`)
      + реальный fetch: юнит парсеров (DDG uddg/лимит, Bing b_algo/
      generic/внутренние ссылки, extractText/сущности), fallback
      DDG→Bing, оба пустые → ok + note, оба упали (HTTP 500) → ошибка,
      202 → warmup + повтор, таймаут, сетевая ошибка, валидация query;
      web.read: текст/title/статус/DATA-обёртка, ровно maxChars при
      обрезании, 404, некорректный URL, ftp, нет url; buildTools:
      регистрация при `web.enabled` true/false. **RUN-ALL PASS (10 тестов)**.
- [x] Live-проверка реальных инструментов: `web.search` «tallest
      building in the world» (результаты {title,url,snippet}, движки
      ddg/bing, ~2 с), `web.read https://example.com` (title «Example
      Domain», HTTP 200, текст в `<<<DATA ... DATA>>>`).

### Агент: continue + лимиты + loop-guard action-cycle (завершено)
- [x] `core/loop-guard.js` — `detectCycle` (сигнал `action-cycle`) больше
      не срабатывает на повтор одной и той же действия/результата: цикл
      требует минимум два различных action-хэша в цикле (`pattern.length
      >= 2`). Постоянный повтор остаётся под `maxSameActionRepeats`
      (жёсткий) и `noProgress`/«повторный результат» (мягкие) — ложные
      positive «застрял в цикле действий» на монотонных задачах сняты.
- [x] `main/main.js` — IPC `agent:continue` (продолжить ход после
      «максимум шагов»: тот же `agentState` + user-сообщение
      «Продолжи…», без повторного системного промпта; новый
      `AgentRunState` при успехе; busy-флаг `chatRunning`; результат —
      обычный `chat:send`-result с сохранением в SQLite) и
      `agent:limits` (список доступных лимитов шагов: 25/50/100/150/200
      из `agent.continueMaxStepLimits`), whitelist в `main/preload.js`.
- [x] `renderer/` — строка под чатом: кнопка «Продолжить выполнение»
      (видима только при `result.resumable === true`) и селектор лимита
      шагов агента (persist в `localStorage`, применяется к новым
      `chat:send`), стили в `styles.css`.
- [x] `core/chat-turn.js` — `turnView` + `resumable`/`resumed`, `done()`
      и `fail(msg, result)` принимают `result.resumable` (максимум
      шагов агента), новый `continue_()` — повторный ход без дубля
      user-сообщения (idempotent, один раз на ход, помечен `resumed`).
- [x] Тесты: `tests/loop-guard-mock.js` (A-B-A-B / A-B-C-A-B-C → цикл;
      постоянный повтор и меняющиеся результаты → НЕ цикл),
      `tests/agent-mock.js` (max-steps сценарий теперь использует
      продвигающиеся `fs.write`-действия, не «цикл»),
      `tests/chat-turn-mock.js` (+20 проверок: resumable через
      fail/done, continue_, один-разовость, resumed-метка).
      **RUN-ALL PASS (10 тестов)**.

### Telegram Remote Assistant (завершено)
- [x] `telegram/api.js` — Bot API-клиент: long polling getUpdates с
      backoff и дедупликацией update_id; отправка текстов (чанки 3500,
      Markdown-сущности, 429-ретраи), фото/документы, getFile с проверкой
      пути, download (≤20 МБ).
- [x] `telegram/security.js` — `authorize`: точный числовой owner, только
      личный чат (`from.id === chat.id`), без ботов; `safeTools`: агенту
      из удалёнки только `text_stats` (без terminal/fs/browser/mcp/project).
- [x] `telegram/state.js` — `data/telegram/state.sqlite` (node:sqlite,
      BEGIN EXCLUSIVE): `seen` (dedup update_id, персистентный), `jobs`
      (очередь ≤5), `convs` (границы диалога/задач — локальные ID не
      раскрываются), `prefs`, `confirms` (разовые подтверждения, TTL 2 мин),
      `files` (BLOB ≤2 МиБ, ≤50), `audit` (последние 2000 событий, без
      содержимого).
- [x] `telegram/files.js` — сохранение вложений по magic-байтам
      (txt/png/jpg), без user-путей, квота BLOB.
- [x] `telegram/gate.js` — межпроцессная SQLite-замок
      (worker-lock.sqlite): один worker; ОС освобождает при смерти
      процесса (без pid-файлов).
- [x] `telegram/service.js` — команды /start /help /stop /new /status
      /tasks /continue /result /files /history /memory /load /unload;
      очередь serializована; rate-limit 20/мин на owner (/stop мимо);
      notBefore (стале-сообщения игнорируются); epoch-abort;
      подтверждения разовые (2 мин); сжатие через core/compress
      (бюджет — config.limits); удалённая память kind `telegram:<owner>`;
      /load и /unload блокируются (lifecycle — только локально).
- [x] `telegram/settings.js` — `data/telegram/settings.json` (атомарно,
      0600); токен бота — Windows DPAPI в
      `%LOCALAPPDATA%\LokalAI-Telegram\token.dpapi` (не в argv, не в git);
      worker без admin-прав (`assertStandard`); detached-запуск worker
      (portable node); статус-heartbeat status.json (10 с).
- [x] `telegram/worker.js` — production-вход: Windows only, loopback-only
      (`engine.host === 127.0.0.1`), getMe + webhook-конфликт, 401/409 →
      стоп, backoff 1 с→60 с, общие лимиты из config.limits
      (defaultTokenBudget, maxAgentSteps, maxToolResultChars); смена
      revision/выключение → стоп.
- [x] `telegram/control.js` — локальный CLI: `disable` (аварийный стоп
      без GUI), `start`, `status`, `identify` (User ID по challenge в
      личном чате — только при выключенной интеграции, без авто-
      изменений).
- [x] `telegram/autostart.ps1` — Task Scheduler: задача
      `LokalAI-Telegram-<hash>` (root+user), AtLogOn, Limited (не админ),
      IgnoreNew, 3 рестарта, StartWhenAvailable, батарея OK.
- [x] `telegram/ipc.js` + `main/main.js` + `main/preload.js` — каналы
      telegram:settings/save/disable/check/autostart (whitelist).
- [x] `renderer/telegram-panel.js` + `.css` — панель в дашборде: токен,
      User ID, шаги (1–12), инструменты, включение, автозапуск Windows
      (Install/Remove), журнал (без содержимого), «Отключить удалённый
      доступ».
- [x] `core/db.js` — close/переиспользование store для общего доступа
      worker'а к `data/lokalai.sqlite`.
- [x] `telegram/test/remote.test.js` — 18 mock-сценариев (локальный
      HTTP-mock Bot API и llama-server, без сети): authorize,
      dedup/confirms, allowlist, files, service (очередь, /stop, история/
      память, temp-файлы, restart, fail-closed /load-/unload, rate-limit),
      межпроцессный gate, polling/backoff/offset, Unicode/Markdown/429,
      image types, перепрошённые ID, сжатие, core llm клиент.
      **18/18 PASS**.
- [x] Windows-особенность тестов: after-хуки node:test исполняются в
      порядке регистрации — fixture закрывает все SQLite-хэндлы
      (svc/store/state) перед удалением temp-каталога; `rmTemp()`
      ретраит EPERM/EBUSY (ОС освобождает файлы с задержкой).
- Известные ограничения: один owner, только личный чат; ≤20 сообщ./мин;
  вложения ≤2 МиБ (txt/png/jpg); удалённые инструменты только
  `text_stats`; токен DPAPI-по-пользователю (локальный агент с
  терминалом под тем же Windows-пользователем может прочитать — поэтому
  инструменты ограничены); /load и /unload — только локально.

### Баг «Assignment to constant variable» в агенте при длинных задачах (завершено)
- **Причина** (stack trace): `core/agent.js` — `const messages` +
  `messages = prepared.messages` в блоке сжатия ВНУТРИ цикла: на
  длинных задачах (история > `limits.defaultTokenBudget`) массив
  сообщений при сжатии ЦЕЛИКОМ заменялся новым — перебиндинг const.
  Падало ровно там, где сжатие реально срабатывало; короткие задачи
  и mock-тесты (история < бюджета) баг не видели. `core/compress.js`
  и блокировка модельных запросов (`gate`) проверены — чисты.
- **Фикс**: `messages` → `let` (это и есть перебиндинг, не «все
  const на let»); неожиданные ошибки ВНУТРИ цикла больше не убегают
  наружу из `agent.run()`: полный stack trace пишется в новый
  локальный журнал `data/errors.log` (`core/error-log.js`, без
  секретов: Telegram-токен/Bearer/`api_key/token/secret/password`),
  ход завершается `reason='agent-error'`; `llm-error` тоже в журнал.
- `main/main.js`: catch хода пишет `data/errors.log` (теги
  `chat`/`chat-turn`/`agent-continue`), GUI-текст для
  `agent-error`/`llm-error`; `telegram/service.js`: сбой задачи →
  тег `telegram-job`.
- Тесты (regression): `tests/agent-mock.js` №12 (длинная задача +
  сжатие внутри цикла: до фикса падает TypeError), №13 (fallback
  hardTrim), №14 (неожиданная ошибка → `agent-error` + запись в
  журнал с полным stack); `tests/gate-lock.js` (замок gate
  освобождается ПОСЛЕ исключения, сериализация, отмена ожидания,
  внешний держатель). Самоочистка temp-каталогов в
  `tests/tools-mock.js` и `tests/mcp-mock.js`. **RUN-ALL PASS
  (11 тестов), Telegram 18/18 PASS.** Реальный llama-server не
  трогали (`/health` ok до/после).

## Как возобновить
1. Прочитать `ARCHITECTURE.md` и этот файл.
2. Проверить движок: `runtime\node\node.exe core\engine-cli.js status`.
3. Проверить supervisor: `runtime\node\node.exe core\supervisor-cli.js status`.
4. Прогнать тесты (мокрого цикла, реальный сервер НЕ трогают):
   `runtime\node\node.exe tests\run-all.js` и
   `runtime\node\node.exe telegram\test\remote.test.js`.
5. GUI-смок (реальный сервер НЕ трогает, только запрос к модели):
   `node_modules\electron\dist\electron.exe . --smoke-test --chat-smoke`.
6. Headless UI-проверка (нужен реальный движок с загруженной моделью!):
   `node_modules\electron\dist\electron.exe . --ui-verify`, затем СРАЗУ
   (файл-снапшот ещё на месте) `--ui-verify-restore`.
7. Headless AGENT-проверка (тоже нужен движок с моделью!):
   `node_modules\electron\dist\electron.exe . --agent-verify`, затем
   СРАЗУ `--agent-verify-restore` (снапшот `data/agent-verify-restore.json`).
8. Выполнить неотмеченные пункты текущей фазы, затем переходить к следующей.
9. **Правило:** реальный llama-server не останавливать без подтверждения;
   остановки/рестарты — только через mock-режим движка.

## Чangelog
- 2026-11-29: Phase 0 завершён; создан каркас проекта, docs, конфиг, portable Node.
- 2026-11-29: Phase 1 завершена: engine (WSL), monitor, llm-клиент, CLI; коммит `f4b5c26`.
- 2026-11-29: Phase 1.5: supervisor (watchdog, без LLM), локальный режим engine
  для mock-тестов, mock-сервер, тесты жизненного цикла PASS. Инцидент: при тесте
  `stop` был остановлен реальный server (агент = сам этот движок) — теперь есть
  правило и инфраструктура для безопасных тестов.
- 2026-11-29: Phase 2 завершена: Electron GUI (чат + стриминг + thinking +
  дашборд), трей, launcher, ярлык на рабочем столе. Найден и исправлен баг
  chat-smoke: модель reasoning-типа (Qwen3.8 thinking) — «размышление»
  съедает `max_tokens`; добавлен парсинг `reasoning_content`, `chat:reasoning`
  и блок «размышление» в чате, `maxTokens: 512` в smoke. RUN-ALL PASS,
  GUI-smoke с чатом PASS (content, reasoning, usage, ~100 ток/с).
- 2026-11-29: Phase 3 завершена: SQLite на `node:sqlite` (диалоги/сообщения/
  память/задачи, WAL, миграция), `core/chat-turn.js` (один активный ход,
  без дублей, aborted), `core/compress.js` (summarizer + hardTrim),
  `core/loop-guard.js`; IPC и UI (списки диалогов/задач/памяти),
  автозаголовок диалога, восстановление незавершённых задач после
  перезапуска. RUN-ALL PASS (6 mock-тестов).
- 2026-11-29: Headless UI-режимы: `--ui-verify` (30 проверок живого UI:
  чат/стоп/диалоги/задачи/память/SQLite/консоль renderer) и
  `--ui-verify-restore` (восстановление после перезапуска, включая
  обрванный ответ) — оба PASS. Исправлено: нехватка `)` в выражениях
  `uvWait` (память, заголовок), CSP-ошибка от инлайнового style,
  идемпотентность прогонов (очистка тестовых остатков, удаление всех
  совпадающих строк памяти).
- 2026-11-29: Phase 4 (основная часть): core/tools (registry, fs,
  terminal, browser, mcp, project, index), core/agent.js (агентный
  цикл с loop-guard, usage, onStep, abort), main.js (initTools/
  closeTools, агентный путь в chat:send с fallback на chatStream,
  chat:step, meta.kind='agent'), preload (chat:step), renderer
  (обработчик chat:step + итоговая строка с числом вызовов
  инструментов). RUN-ALL PASS (9 mock-тестов).
- 2026-11-29: Веб-инструменты: `core/tools/web.js` — web.search
  (DuckDuckGo html + Bing-fallback, uddg-декод, 202-warmup, дедупликация)
  и web.read (HTML→текст, title, maxChars, обёртка `<<<DATA ... DATA>>>`),
  `config.web`, регистрация в `buildTools`, `tests/web-mock.js`
  (локальный HTTP mock, 10 сценариев). RUN-ALL PASS (10 тестов).
  Live: поиск и чтение страницы работают.
- 2026-11-29: Phase 4 завершена — live-проверки: `--agent-verify`
  (44 проверки: fs/terminal/browser, многошаговая, стоп, loop-guard,
  сжатие, SQLite) и `--agent-verify-restore` (12) — оба PASS.
  Исправлено по результатам live: OpenAI-формат tool_call-истории
  (flat-формат → HTTP 500 «Missing tool call type»), единственное
  ведущее system-сообщение (сводка сжатия + system агента; Jinja
  «System message must be at the beginning»), захват результата хода
  на main-стороне (lastChatResult), детерминированный S7-промпт.
  ARCHITECTURE.md: §4.1 (сжатие), §5 (форматы + live-режимы).
- 2026-11-29: Агент continue/лимиты: `agent:continue` + `agent:limits`
  (IPC/preload), UI «Продолжить выполнение» + селектор лимита шагов,
  `core/chat-turn.js` — resumable/continue_ (повторный ход без дубля
  user-сообщения). loop-guard: `action-cycle` теперь требует ≥2
  различных действия в цикле (постоянный повтор — на
  maxSameActionRepeats/noProgress). RUN-ALL PASS (10 тестов).
- 2026-11-29: Telegram Remote Assistant завершён: worker (portable node,
  без Electron), Bot API (long polling, backoff, 429), security (owner,
  личный чат, safeTools), state.sqlite (dedup, очередь, confirms, files,
  audit), gate (межпроцессный SQLite-замок), service (команды, rate-limit,
  сжатие, удалённая память), DPAPI-токен, GUI-панель, автозапуск
  (Task Scheduler), control CLI (disable/start/status/identify).
  Тесты: telegram/test/remote.test.js — 18/18 PASS (mock, без
  сети/модели). Исправлен Windows-особый cleanup в тесте (закрыть
  SQLite-хэндлы перед rm, retry EPERM/EBUSY). Обновлены README/
  PROGRESS/ARCHITECTURE.
- 2026-11-29: Базовый фикс: const messages → let (сжатие внутри цикла, stack trace agent.js:174) + data/errors.log (core/error-log.js) + reason=agent-error. RUN-ALL PASS (11), Telegram 18/18.

## Интеграция параллельных изменений

- База аудита — `main` на `265a8b9`. В ней уже были Agent Workspace, погода, параллельные пакеты инструментов чтения, веб-поиск, LAN Remote control, Telegram Remote Assistant и точка загрузки локального Telegram Personal Assistant.
- Сначала добавлена `feature/generation-settings` (`90b1f19`, `5101adc`, `cfd666e`, `72046d7`), затем `feature/provider-delegation` (`6619d2b`, `d41e851`). Обе истории сохранены в merge-коммитах.
- `installer-download` (`9d375c8`) содержит готовые EXE, ZIP и контрольные суммы прежних сборок. Исходники установщика и workflow выпуска уже находятся в `main`. Публичный список GitHub на момент аудита показывал 0 открытых и 0 закрытых Pull Requests.
- Код Telegram Personal Assistant ищется в локальном проекте `data/projects/telegram-personal-assistant`. В удалённых ветках доступна точка подключения, а файлы локального проекта не отслеживаются.

### Длительные команды и локальный Gradle

- Терминал и локальный Gradle используют общий исполнитель с потоковыми журналами, тайм-аутами запуска и выполнения, остановкой и защитой от одновременного повтора.
- Для Gradle доступны auto, online и offline. Промах кэша выделяется отдельно от ошибки компиляции и предупреждений устаревания. Доступ к сети виден в запросе подтверждения.
- Ожидание инструмента не создаёт запросов к модели. После прерывания процесса этап сохраняет ссылки на журналы и контрольную точку.
- Требуется ручная проверка на реальных Windows/WSL и проекте с пустым кэшем Gradle. Для произвольной команды `wsl.exe`, запущенной на Windows, завершение дерева Windows не гарантирует завершение уже отделившихся процессов Linux.

### Управление профилями движка

- Форма сохраняет текущий профиль по ID, синхронизирует поля с расширенным JSON и показывает несохранённые изменения. JSON-диагностика содержит строку и столбец.
- Профили могут быть созданы, переименованы, продублированы, сравнены, импортированы, экспортированы и удалены с подтверждением. При удалении применённого профиля можно выбрать замену.
- Показываются выбранный профиль, применённая версия настроек и сведения о фактическом сервере. Если API отвечает, но ожидаемый modelId отсутствует, отображается список моделей сервера и способ исправить профиль.

### Agent Runtime 2.0, первый этап

- Подтверждён и снят ручной барьер между обследованием и выполнением. Обследование сохраняется, а его выполнение не отображается как 99% готовности проекта.
- Обычные этапы и проверка файловых артефактов работают без Gradle. Явно запрошенные проверки сохраняют существующие требования разрешений.
- Добавлен прямой argv-запуск WSL-профиля с отдельной рабочей директорией и сохранением lease. Linux-проверка покрывает пути с пробелами и кавычками, аргументы и код выхода. Для подтверждения первопричины на пользовательской машине нужен журнал неудачного запуска.
- Следующие этапы: доверенные политики для клонирования и зависимостей с явным сетевым разрешением, восстановление наблюдения за долгим процессом после перезапуска, расширение файловой диагностики и ручная проверка сценариев GitHub, карт, LibreOffice и WSL2.

### Критерии полезного действия для этапов исследования

- Доступны устойчивые доказательства прогресса для поиска, открытия и чтения страниц, чтения файлов и документов, записи артефактов и завершённых проверенных команд.
- Пустая выдача, повтор данных и ошибки остаются диагностикой. Бюджет бесплодных запросов и число смен стратегии редактируются в плане.
- Регрессии охватывают 120 инструментальных действий, смену подхода после промежуточного текста, чтение реальной страницы локальным Chromium и отчёт Markdown в Electron.

### Длительное исследование и виртуальные списки

- JSON-партии сохраняются отдельно от контекста модели, с объединением по ключу и измеряемой достаточностью.
- Нативное колесо и ожидание изменений проверены на динамическом вложенном списке, который удаляет предыдущую карточку из DOM.
- Реальные Яндекс.Карты и 2ГИС недоступны из облака по HTTP 403. Необходимо проверить виртуализацию на этих сайтах и реальный цикл LibreOffice/XLSX на целевом Windows.
- Остаются общий планировщик параллельных пакетных заданий, долговременный HTML/DOM-кеш, восстановление браузерной сессии после перезапуска приложения и отдельный сценарий ожидания CAPTCHA с ручным продолжением. Код не обходит защиту сайтов.

### P0: сохранение браузерных данных и восстановление стратегии

- Добавлены наборы данных задачи в существующей SQLite, инструменты сохранения, чтения и экспорта. Браузер может сохранить только явный массив и выбранные поля автоматически или перед сменой контекста.
- Реальные тесты Chromium проверяют навигацию 200 + 100, раздельные вкладки и восстановление CDP. Интеграция проверяет открывание XLSX и 300 строк после перезапуска процесса, когда установлен LibreOffice.
- Реестр исчерпанных стратегий и компактное восстановление проверены на исчезнувшей переменной браузера и разных формулировках одной мысли. Детектор эвристический, подтверждённые операции и результаты имеют приоритет над сходством текста.
