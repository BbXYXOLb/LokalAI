# ARCHITECTURE — LokalAI

[Основной архитектурный план развития LokalAI](docs/runtime/AUDIT.md) · [Матрица приёмки](docs/runtime/ACCEPTANCE.md)

Проектирование «постоянной агентной оболочки». Этот файл — источник истины для
продолжения разработки после потери контекста.

## 1. Стек
- **GUI**: Electron (Node.js). UI — HTML/CSS/JS, язык интерфейса: русский.
- **Ядро агента**: чистые Node.js-модули в `core/` (тестируются без Electron).
- **SQLite**: `node:sqlite` (встроен в Node ≥ 22, без нативных зависимостей) — история,
  долговременная память, задачи (Phase 3+).
- **Терминалы**: `node-pty` (интерактив) + `child_process` (одноразовые команды).
- **Браузер**: `playwright` — изолированный профиль в `data/browser`.
- **MCP**: собственный лёгкий клиент (newline-JSON по stdio / POST JSON-RPC 2.0),
  внешний SDK не тянем.
- **Движок**: `wsl -d Ubuntu-24.04 -- <launchScript>` → `llama-server`
  (OpenAI-совместимый API, порт 8003, ключ `llamacpp`).

## 2. Движок (core/engine.js)
**Источник правды** — `/home/grigory/ai-build/recipes-qwen3.8-27b-5070ti/pi2-llama-server`.
Он читает переменные окружения (дефолты указывают на *чужую* машину, поэтому
**обязательно** экспортируем свои): `PI2_LLAMA_SERVER_BIN`, `PI2_LLAMA_MODEL`,
`PI2_DRAFT_VOCAB`, `PI2_CTX` (переопределение контекста). Скрипт делает
`exec llama-server ... --port 8003 --api-key llamacpp --host 127.0.0.1 --metrics ... --spec-type draft-mtp ...`.

**API (проверено):**
- `GET /health` → `{"status":"ok"}` (без ключа).
- `GET /v1/models` → требует `Authorization: Bearer llamacpp`.
- Модель `huihui-qwen3.8-27b-abliterated-gsq-rco-iq3-s`: `n_ctx=131072`, `n_params≈27.3B`,
  файл 11.56 GiB, квант `IQ3_S 3.4375 bpw`.

**Логика (режим `wsl`, продакшн):**
- `startWsl()`: (1) если `http://127.0.0.1:8003/health` → `ok` и модель на месте → **переиспользовать**
  (модель ~12 GiB в VRAM, не грузить дважды); (2) иначе в WSL
  `PI2_*=... nohup <script> > <log> 2>&1 & echo $! > <pidfile>`;
  (3) поллинг `/health` + `/v1/models` до готовности (timeout `readyTimeoutSec`).
- `stopWsl()`: `kill -TERM <pid>` из pidfile (скрипт делает `exec`, pid = llama-server),
  ждать закрытия порта; фолбэк `pkill -f 'llama-server --model <model>'`.
- `status()`: `{ running, modelLoaded, ctx, model, host, port, pid, mode }`
  из `/health` + `/v1/models` (+ pidfile).

**Режим `local` (тесты/mock):** `engine-state.json` в `data/` хранит
`{ mode, pid, host, port, command, log }`. `startLocal()` спавнит команду
(по умолчанию `engine.localCommand`) прямо в проекте, `node` подменяется
`process.execPath` (portable runtime, Windows). `stopLocal()` — `SIGTERM` по pid.
`status()` в режиме `local` смотрит только host/port из state — реальный
сервер на 8003 не затрагивается. `setMode('wsl'|'local')` переключает режим.

### 2.1 Supervisor (core/supervisor.js)
Независимый от LLM watchdog (отдельный процесс, может жить без UI):
- Состояние: `data/supervisor-state.json`
  `{ desired: 'on'|'off', managed, restarts, lastError, lastReady, since, pid }`.
- `run()` — цикл каждые `SUP_TICK_MS` (15 с по умолчанию):
  - `desired=on` и движок не готов → `engine.start({force:true})`,
    счётчик `restarts`, после 10 попыток — backoff (ждёт ручного вмешательства).
  - `desired=off`, `managed=true` и движок работает → `engine.stop()`.
  - `managed=false` (стартовое) — уже работающий сервер НЕ трогаем.
- `starting`-флаг защищает от двойного запуска в соседних тиках.
- `supervisor-cli.js`: `run` / `on` / `off` / `status`.
- **Правило разработки:** реальный server не останавливаем без подтверждения
  пользователя; жизненный цикл тестируется mock-сервером (`tools/mock-server.js`)
  и тестами `tests/lifecycle-mock.js`, `tests/supervisor-mock.js`.

### 2.2 Mock-сервер (tools/mock-server.js)
OpenAI-совместимый заглушка llama-server: `/health`, `/v1/models`,
`/v1/chat/completions`; имитирует задержку загрузки (`--ready-delay`);
пишет события в `data/mock-server-events.jsonl` (доказательство запуска/остановки
процесса). Экспорт `createServer()` для тестов + CLI-обёртка (`require.main`).

## 3. Мониторинг (core/monitor.js)
- VRAM/температура/утилизация/мощность — `nvidia-smi --query-gpu=... --format=csv,noheader`.
- Контекст/скорость — llama.cpp `/metrics` (скрипт запускает с `--metrics`) +
  замер по стриму (токены/с, elapsed, TTFT).
- Тик ~1 с; результаты в памяти + push в GUI (IPC).
- `snapshot({ minIntervalMs, force })` — кэш снимка: внутри
  `minIntervalMs` возвращается записанный снимок с `cached: true`,
  `force: true` — принудительный сбор. main.js во время активного хода
  (`currentAbort`) снижает частоту: `minIntervalMs: 3000`, иначе 1200 —
  nvidia-smi/`/metrics` не отнимают CPU/GPU у генерации.

## 4. Память (core/{conversation,memory,tasks}.js) — SQLite `data/lokalai.sqlite`
- `conversations(id,title,created,updated)` / `messages(id,conv_id,role,content,ts,meta)`.
- `memory(id,kind,text,importance,created)` — долговременные факты; поиск по ключевым словам
  (без эмбеддингов — не тянем вторую модель).
- `tasks(id,title,status,context,steps_json,updated)` — незавершённые задачи → resume.

### 4.1 Сжатие контекста (core/compress.js)
- Бюджет токенов (`limits.defaultTokenBudget`, дефолт 24000): при превышении
  старые сообщения (последние `keepRecent` остаются) суммаризируются основной
  моделью (summarizer injectable), при неудаче — hardTrim (head + последние).
- Сводка добавляется в СУЩЕСТВУЮЩЕЕ ведущее `system`-сообщение (или создаётся
  одно ведущее), а не вторым `system` — шаблон Jinja llama.cpp роняет второе
  `system` после начала разговора («System message must be at the beginning»,
  HTTP 500). Сводка сохраняется в `conversations.summary` и переиспользуется.
- Агентный путь (`core/agent.js`) аналогично сливает ведущие `system`-сообщения
  переданной history (после сжатия там идёт system со сводкой) в своё ведущее
  system-сообщение — на сервер уходит ровно одно `system` на позиции 0.
- **Инвариант user-запроса:** любой запрос к модели обязан содержать хотя бы
  одно user-сообщение (шаблон Jinja Qwen3 требует `{{% set user_message %}}`;
  иначе «No user query found in messages»). Изначальный user-запрос может быть
  ЕДИНСТВЕННЫМ user-сообщением в истории (агентный цикл: все остальные
  сообщения — assistant/tool), поэтому `planSplit` выносит первое user-сообщение
  после head в отдельный сегмент `leadUser`, который НЕ попадает ни в сжатие,
  ни в hardTrim. `applySummary` сохраняет `leadUser`; `prepareMessages`
  возвращает исходный список, если сжимать нечего. Итоговый порядок:
  head/сводка (system, позиция 0) → исходный user → последние `keepRecent`.
  Regression-тесты: `tests/compress-mock.js` (9, 9b), `tests/agent-mock.js` (15).

## 5. Агентный цикл (core/agent.js)
- plan → tool call → observe → повтор, до выполнения или лимита.
- Инструменты описаны JSON-Schema (function calling, `/v1` `tools`).
- Остановка по: `done` (ответ без tool_calls), `maxAgentSteps`, `aborted`
  (AbortController — «Стоп»/экстренный стоп), loop-guard
  (`same-action-repeated`, `max-loops`), `llm-error`, `agent-error`
  (неожидаленный сбой внутри цикла — stack trace в `data/errors.log`).
- `usage` — сумма всех LLM-вызовов хода; каждый шаг логируется через
  `onStep` ({kind: tool|llm-error|final, step, name, ok, ms, guard}).
- При `max-steps` возвращается последний текст модели (частичный результат).
- Повторяющийся результат (loop-guard «repeated-result») — мягкая аннотация
  в tool-сообщении, цикл продолжается.
- **Параллельные партии инструментов** (`limits.maxConcurrentTools`,
  дефолт 1, clamp 1..8; в config.json — 4): если ВСЕ tool-вызовы ответа
  модели — read-only (`parallel: true` в метаданных — `tools.meta()`
  обёртки workspace, fallback `registry.get()`) и их число ≤
  `maxConcurrentTools` — исполняются одновременно (`Promise.all`),
  иначе — последовательно, как раньше. Мутационные инструменты
  (browser.*, fs.write, terminal, project и т.п.) в параллельную
  партию никогда не попадают. Шаги партии несут `parallel: true`
  в `onStep`; `stepNo++` при map() синхронный, но номер шага
  фиксируется после await — все шаги партии несут финальный номер.
  Регрессии: `tests/agent-mock.js` №16–19, №21 (meta-обёртка).
- **`maxAgentTokens`** — потолок генерации одного LLM-вызова
  (`limits.maxAgentTokens`, дефолт 4096, clamp 256..32768);
  передаётся каждому `chatComplete` хода.
  Регрессия: `tests/agent-mock.js` №20.
- Сжатие ВНУТРИ цикла при превышении `limits.defaultTokenBudget`:
  `messages` — `let` (при сжатии массив ЦЕЛИКОМ заменяется на сжатый;
  раньше `const` ронял «Assignment to constant variable» на длинных
  задачах — regression-тесты `tests/agent-mock.js` №12–13).
- Неожидаленная ошибка ВНУТРИ цикла (сжатие, вспомогательные функции)
  не уходит наружу: полный stack trace — в `data/errors.log`
  (`core/error-log.js`), ход завершается `reason='agent-error'`
  (GUI: «внутренняя ошибка агента», регрессия — `agent-mock.js` №14).
  `llm-error` также пишется в журнал (`agent-llm`).
- Интеграция в GUI: `chat:send` (main.js) использует агента, если
  `config.agent.enabled !== false` и registry собран; иначе обычный
  `llm.chatStream`. Промпт/история: агент добавляет вопрос сам — main
  отделяет последний user-сообщение. Финальный ответ уходит одним
  `chat:delta` (без дублей: дельты во время tool-шагов не стримятся),
  шаги — по каналу `chat:step` (строка состояния в GUI). Ответ
  сохраняется в SQLite с `meta.kind='agent'` (reason, llmCalls, steps).
- Формат history tool-calls (live-проверено с llama.cpp): ассистент
  — `tool_calls: [{ id, type: 'function', function: { name, arguments } }]`,
  tool-сообщения — соответствующий `tool_call_id` и строковый `content`.
  Flat-формат сервер отклоняет: HTTP 500 «Missing tool call type».
- Live-проверка (нужен движок с загруженной моделью):
  `electron . --agent-verify` — 44 проверки (fs/terminal/browser,
  многошаговая задача, экстренный стоп, loop-guard, сжатие, SQLite),
  `electron . --agent-verify-restore` — восстановление после перезапуска
  (12 проверок, читает `data/agent-verify-restore.json`).
- Незавершённое состояние сохраняется в `tasks`.

## 6. Защита от зацикливания (core/loop-guard.js)
- Хэш `sha1(tool + нормализованные аргументы)`.
- Одно и то же действие `maxSameActionRepeats` раз подряд → стоп/сигнал модели.
- Повторяющийся результат (не меняет состояние) → учёт; лимиты `maxAgentSteps`, `maxLoops`.

## 7. Безопасность (core/security.js)
- **Опасные действия** (rm/запись вне песочницы, sudo, сеть, MCP, запуск проектов)
  → подтверждение в GUI (`confirmDangerous=true`).
- **Allowlist/Blocklist** команд: `allowedWritePaths`, `blockedCommandPatterns`.
- **Prompt-injection**: текст со страниц/файлов = **данные**, не инструкции;
  оборачиваем в `<<<DATA ... DATA>>>`; агенту запрещено менять `safety`-поля
  (`agentCanDisableSafety=false` — только пользователь через GUI).
- **Изоляция**: файлы по умолчанию в `data/projects`; браузер — отдельный профиль;
  cwd терминала — песочница.
- **Экстренный стоп**: флаг в памяти + `AbortController` на стрим + остановка цикла.

## 8. Инструменты (core/tools/*) — registry
- `fs.js` — read/list/write/mkdir/move/delete (песочница + разрешённые пути).
- `terminal.js` — run(cmd, shell=win|linux, cwd) → {stdout,stderr,exit}; интерактив через node-pty.
- `browser.js` — open/goto/click/type/fill/screenshot/eval (playwright, `data/browser`),
  адаптер инжектится (тесты без playwright).
- `mcp.js` — подключение к MCP-серверам (stdio/http); их инструменты добавляются
  в registry с префиксом `mcp__<сервер>__`; сбой одного сервера не роняет остальных.
- `project.js` — create/run/test проекта (npm/python), запуск в песочнице
  `data/projects`; create — строгий safe-name, run/test — только проверка,
  что каталог существует и внутри песочницы.
- `web.js` — web.search (DDG и Bing стартуют ПАРАЛЛЕЛЬНО; Bing
  используется только если у DDG нет полезных результатов —
  fallback по результатам, а не по таймауту; при 202 — warmup+повтор;
  `b_algo`, иначе внешние `h2>a`; дедупликация, `maxResults`
  1–20), web.read (HTML→текст: вырезается script/style/head/nav/footer,
  title, обрезка до `maxChars`, обёртка `<<<DATA ... DATA>>>`)
  и weather (погода через `wttr.in?format=j1&lang=ru`; запрос
  web.search на город коротко замыкает в weather);
  конфиг `web: { enabled, timeoutMs, maxResults }`, выключение —
  `web.enabled=false`; зависимости injectable (тесты — локальный
  HTTP mock; `tests/web-mock.js` — вкл. параллельный старт DDG/Bing
  и weather).
- `documents.js` — document.read (текст из DOCX/PPTX/XLSX/PDF,
  offset/limit) и document.ocr — read-only.
- Формат инструмента: `{ name, description, inputSchema, run() }`
  (+ флаг `parallel: true` — read-only, см. §5).
- `registry.call()` никогда не бросает: `{ ok, result } | { ok: false, error }`.
- **Параллельные метаданные** (§5): `parallel: true` имеют ровно
  fs.read, fs.list, project.list, web.search, web.read, weather,
  document.read, document.ocr. `registry.meta(name)` отдаёт
  `{ name, description, parallel }`; обёртка `main/workspace.js`
  — `tools.meta(name)` для агента. Авто-одобрение (workspace,
  `data/workspace-tool-policy.json`) по умолчанию даёт ровно этому
  набору режим «allow», остальное — «confirm» (диалог); `$automatic`
  — явный глобальный режим пользователя.
- Lifecycle: `main.js` `initTools()` при `whenReady` (buildTools + addMcpTools),
  `closeTools()` при `will-quit` (MCP-клиенты + registry.close() закрывает
  браузер). Ошибка initTools → registry=null → чат на обычном стриминге.

## 9. GUI (main/*, renderer)
- Окно: чат, дашборд мониторинга (VRAM/temp/ctx/tok/s), панель задач, настройки.
- **Tray**: показать/скрыть, статус модели, экстренный стоп, выход.
- **Экстренный стоп** — останавливает цикл и (опц.) выгружает модель.
- IPC: `preload.js` → `contextBridge` → безопасные каналы (`ipcRenderer.invoke/on`),
  `contextIsolation=true`, `nodeIntegration=false`.

## 10. Данные и конфиг
- `config/config.json` — пути, API, лимиты, safety, web, MCP-серверы.
- `data/` — SQLite, профиль браузера, проекты, логи (в `.gitignore`).
- `data/errors.log` — локальный журнал ошибок (`core/error-log.js`):
  полный stack trace + тег + контекст; секреты вычищаются (Telegram-токен,
  `Bearer`, `api_key/token/secret/password/authorization`). Точки записи:
  agent-цикл (`agent`, `agent-llm`), ходы чата (`chat`, `chat-turn`,
  `agent-continue`), Telegram-задачи (`telegram-job`). Переопределяется
  `LOKALAI_ERRORS_FILE` (тесты).
- `data/telegram/` — Telegram Remote Assistant: settings.json (0600,
  атомарно), state.sqlite (dedup, очередь, confirms, files, audit),
  status.json, worker-lock.sqlite. Токен — `%LOCALAPPDATA%\LokalAI-Telegram`
  (DPAPI, не в git).

## 11. Расширение
- Новый инструмент = файл в `core/tools/` + запись в registry (+ виджет UI при необходимости).
- Новый MCP-сервер = строка в `config.mcp.servers` → `mcp.js` подхватит инструменты.
- Новый модуль ядра = файл в `core/` + тест в `tests/`.

## 12. Telegram Remote Assistant (telegram/)

Удалённый доступ из личного Telegram-чата владельца. Принципы: токен бота
— корневой секрет (DPAPI, не в argv, не в git), один owner, только личный
чат, ограниченные инструменты, fail-closed при любой неоднозначности.

### Модель процессов
- `worker.js` — отдельный процесс (portable node, detached; без Electron,
  без запуска модели, без слушающих сокетов). Запуск — из GUI
  (`telegram:save`) или Планировщика Windows (`autostart.ps1`: AtLogOn,
  Limited, IgnoreNew, 3 рестарта).
- Один экземпляр — SQLite-замок `gate()` на `worker-lock.sqlite`: ОС
  освобождает блокировку при смерти процесса (без pid-файлов). Замок
  надёжно освобождается и после исключения из задачи (`finally`),
  регрессия — `tests/gate-lock.js`.
- `status.json` — heartbeat (10 с): connecting/polling/backoff/
  unauthorized/webhook_conflict/error/offline; показывается в GUI-панели.
- Смена настроек (revision) или аварийное выключение (enabled=false) →
  worker останавливается в пределах секунды (проверка `enabled()`).

### Авторизация и состояние
- `authorize()` — точный числовой owner ID, `chat.type === 'private'`,
  `from.id === chat.id`, без ботов, без username/чужих callback'ов.
- `data/telegram/state.sqlite` (node:sqlite, BEGIN EXCLUSIVE):
  `seen` (dedup update_id, персистентный), `jobs` (очередь ≤5, serial),
  `convs` (границы диалога/задач — локальные ID не раскрываются),
  `confirms` (разовые подтверждения, TTL 2 мин), `files` (BLOB ≤2 МиБ,
  ≤50), `audit` (последние 2000 событий, без содержимого), `prefs`.
- `notBefore` — обновления старше момента включения игнорируются
  (anti-replay); epoch-abort: abort активного epoch не ломает очередь
  для следующего сообщения.

### Лимиты (общие, из config.json)
- Шаги: min(GUI 1–12, `config.limits.maxAgentSteps`).
- Бюджет контекста: `config.limits.defaultTokenBudget`; результат
  инструмента: `config.limits.maxToolResultChars`.
- Частота: 20 сообщ./мин на owner (`/stop` мимо).
- Текст: 12000 символов (отправка чанками по 3500).
- Вложения: ≤2 МиБ, txt/png/jpg (magic-байты), ≤50 на owner.
- Инструменты удалёнки: только `text_stats` (allowlist `safeTools`;
  terminal/fs/browser/mcp/project запрещены).
- Память удалёнки: kind `telegram:<owner>` (≤15 фактов в контексте,
  100 в хранилище); локальные диалоги/задачи не раскрываются.
- `/load`, `/unload` из удалёнки — блокируются (lifecycle — только
  локально).

### Секреты и изоляция
- Токен: Windows DPAPI (per-user) — `%LOCALAPPDATA%\LokalAI-Telegram\token.dpapi`
  (0600, атомарно). Не в argv, не в git. Локальный агент под тем же
  Windows-пользователем может его прочитать — отсюда ограниченные
  инструменты.
- Worker отказывается работать с повышенными правами (`assertStandard`).
- Движок — только loopback: `config.engine.host === '127.0.0.1'`.
- Webhook бота активен → worker останавливается (`webhook_conflict`);
  401 → `unauthorized` (стоп), 409 → `conflict` (стоп), сетевые ошибки →
  backoff 1 с→60 с.

### GUI и локальный контроль
- Панель `renderer/telegram-panel.js`: токен, User ID, шаги, инструменты,
  включение, автозапуск Windows (Install/Remove/Status), журнал
  (без содержимого), «Отключить удалённый доступ».
- IPC: `telegram:settings`, `telegram:save`, `telegram:disable`,
  `telegram:check`, `telegram:autostart` (whitelist в `main/preload.js`).
- CLI `telegram/control.js`: `status` / `start` / `disable` (аварийный
  стоп без GUI) / `identify` (User ID по challenge в личном чате — только
  при выключенной интеграции, без авто-изменений).

### Тесты
`telegram/test/remote.test.js` — 18 сценариев, все mock (локальный HTTP
mock Bot API и llama-server, без сети): авторизация, dedup, allowlist,
файлы, очередь, /stop, изоляция истории/памяти, temp-файлы, restart
остановленной задачи, /load-/unload fail-closed, rate limit,
межпроцессный gate, polling/backoff/offset, Unicode/Markdown/429,
image types, перепрошённые ID, сжатие, реальный core llm клиент на
изолированном HTTP mock. Windows: after-хуки node:test исполняются в
порядке регистрации — fixture закрывает все SQLite-хэндлы перед
удалением temp-каталога; `rmTemp()` ретраит EPERM/EBUSY.

## 13. Roadmap
- Phase 0: разведка ✅
- Phase 1: фундамент — config, engine (wsl+local), monitor, llm-клиент, CLI-проверка ✅
- Phase 1.5: supervisor (watchdog) + mock-тесты жизненного цикла ✅
- Phase 2: GUI (Electron) + чат + трей + ярлык ✅
- Phase 3: память/история/задачи (SQLite) + loop-guard ✅
- Phase 4: инструменты (fs/terminal/browser/MCP/project) + агентный цикл ✅
- Phase 5: безопасность/подтверждения, изоляция, electron-builder, дашборд (текущая)
- Telegram Remote Assistant: worker, DPAPI-токен, автозапуск Windows,
  18 mock-тестов ✅

## 14. Конвенции
- Ядро не импортирует Electron; Electron импортирует ядро.
- I/O-ошибки — в `data/*.log` + события в GUI.
- Тесты в `tests/` (запуск `node tests/run-all.js`) и
  `telegram/test/remote.test.js` (Telegram, 18 сценариев).
- Точки входа CLI: `core/engine-cli.js`, `core/llm-cli.js`.

## 15. Уровни мышления и фоновое делегирование

GUI передаёт уровень мышления через IPC. Маршрут запроса выбирает requestRoute независимо от уровня. Короткий вопрос идёт в чат, прямое действие использует agentTurn, сложная цель передаётся существующему планировщику. Разрешение на фоновое выполнение хранится отдельно. Для прямого действия и проектного этапа toolRecovery связывает журнал действий, свидетельства прогресса и консультации. Счётчик обращений учитывает также ручные вызовы делегирования.

Уровень регулирует инструкцию проверки и бюджет рассуждений в пределах одного ответа. Параметры llama-server зависят от /props, Ollama проверяет возможности модели. `core/generation.js` рассчитывает входной бюджет с учётом резерва генерации, а `core/agent.js` учитывает схемы инструментов и уведомления о фоновых задачах до вызова модели. Telegram использует тот же расчёт с отдельными ограничениями и своим безопасным набором инструментов. Метрики кэша передаются в мониторинг из ответа сервера, когда сервер их сообщает.

`core/generation-loop.js` и `core/llm.js` проверяют повторы внутри потока текста, рассуждения и аргументов инструмента. При обрыве потока или невалидном пакете агент сохраняет последний корректный шаг и применяет общую политику повторных запросов. `core/loop-guard.js` по-прежнему проверяет повторяющиеся действия между шагами.

`core/provider-delegation.js` управляет фоновыми задачами внешних моделей. Инструменты фоновой отправки доступны только локальному агенту с локальной основной моделью. В контрольной точке диалога сохраняются профиль и счётчик запросов провайдера. Сохранение журнала использует существующее хранилище Agent Workspace. Политика разрешений применяется к инструментам через тот же реестр.

### Длительные локальные команды

`core/process-jobs.js` запускает локальные команды терминала и Gradle Wrapper. Метаданные и отдельные потоки stdout/stderr хранятся в `data/process-jobs`. SQLite хранит ссылки из этапа на процессы. После аварийного прерывания незавершённый журнал можно прочитать, а команду можно повторить вручную. Идентификатор ОС из предыдущего сеанса не используется для управления процессом.

Оркестратор ждёт завершения инструмента одним вызовом. UI получает ограниченный поток обновлений. Агент получает структурированный результат с кодом, причиной и ID, а при необходимости читает журнал постранично через `terminal.output` в том же диалоге.

Локальная проверка `lokalai-android-local apk|unit [auto|online|offline]` запускает Wrapper за пределами Docker после подтверждения. Auto начинает с кэша и повторяет сборку с сетью один раз при подтверждённом промахе кэша. Согласие на этот повтор отображается вместе с командой. Используется существующий `GRADLE_USER_HOME` или постоянный кэш пользователя `~/.gradle`. Docker-рецепты сохраняют прежнюю сетевую изоляцию и собственный жизненный цикл контейнера.

### Профили запуска модели

`core/engine-profile-store.js` обновляет профиль по постоянному ID и выдаёт новый ID только при создании, дублировании или импорте. Загрузка конфигурации сохраняет все прежние записи, включая одноимённые. Применённые параметры хранятся в снимке `engine.profile`; изменения сохранённой записи вступают в силу после применения. Смена команды запуска принадлежавшего LokalAI движка требует его остановки. Идентификатор модели и другие параметры подключения того же профиля можно обновлять без перезапуска, если рецепт запуска и адрес остались прежними.

Защищённые ключи хранятся по ID отдельно от параметров. Экспорт JSON включает args и env, а хранилище ключей исключено. Импорт открывает черновик, который можно проверить, переименовать и сохранить. Для внешнего сервера интерфейс показывает фактический адрес и модель API. Для подтверждённого запуска LokalAI показывается ID профиля, связанный с собственным процессом или WSL lease.

### Продолжение после обследования

После выполнения локального read-only этапа оркестратор передаёт локальному планировщику исходную цель и краткий итог обследования. Продолжение проходит существующую валидацию путей, зависимостей, артефактов и критериев в пределах исходных бюджетов. Новые этапы зависят от сохранённого обследования. Модель не может выдавать себе файловые разрешения. Если продолжение отклонено, план и выполненное обследование доступны для повторного планирования и ручного редактирования.

Команда проверки запускается, когда она задана в настройках. Критерии файлов, HTML-ссылки и контракты проверяются независимо. Для этапов с объявленными документами переиспользуются локальные document.read и document.create. Запись ограничена артефактами этапа. Веб-поиск доступен зарегистрированным проектам с разрешением передачи данных и проверяет это разрешение перед каждым запросом.

Профиль WSL запускается через аргументы `wsl.exe -d … --cd … --exec env …`. Профиль без рабочей директории использует домашний каталог Linux, как при `--cd ~`. Собственный Linux-процесс остаётся связанным с lease. Для исполняемого скрипта используется shebang, для читаемого скрипта без execute-бита сохраняется запуск через Bash.

### Прогресс внутри этапа

`core/project-progress-guard.js` оценивает каждый запрос вместе с результатами его инструментов. Новые наблюдения получают устойчивый отпечаток, который хранится с контрольной точкой. Пустая выдача, ошибка и повтор данных не сбрасывают счётчик. Когда окно исчерпано, агент получает указание сменить подход в рамках оставшегося бюджета и одного настраиваемого числа автоматических попыток. Для каждого запроса сохраняются исход, инструменты и категории новых или повторных наблюдений без текста страниц и аргументов.

Этапы сетевого исследования с разрешением передачи данных получают изолированный браузер с открытием страницы и чтением видимого текста. Модель не получает выполнение произвольного JavaScript, загрузку файлов или браузерную сессию пользователя. Отчёт этапа сохраняется после проверки артефактов и отображается как Markdown с отключённым HTML.

### Устойчивый сбор записей и завершение артефактов

Для количественных задач план может объявить критерий `records` у JSON-артефакта. Он задаёт уникальный ключ, обязательные поля, цель и режим minimum, exact либо approximate. Для approximate допуск задаётся явно и проверяется валидатором. `data.merge` объединяет очередную партию по ключу, атомарно заменяет объявленный артефакт внутри workspace и возвращает измеренные счётчики. После перезапуска счётчики пересчитываются из файла. Модели передаются метрики и список недавних методов, а не все сохранённые записи.

`document.create` в файловом этапе поддерживает построение таблицы непосредственно из сохранённого массива JSON. Критерий `workbook` требует открыть итоговый XLSX через существующий локальный обработчик документов и проверить читаемые данные. LibreOffice остаётся зависимостью этого пути.

`browser.scroll` ищет ближайший прокручиваемый контейнер, посылает нативное колесо Chromium, измеряет scrollTop/scrollHeight/clientHeight и отслеживает устойчивые ключи элементов. Действие возвращает измерения, новые элементы и признак конца. Данные следует сохранять через data.merge перед переключением источника. Успешная выдача web.search кешируется в памяти этапа до пяти минут и обновляется с refresh:true.

### Данные задач и управляемые вкладки

SQLite хранит наборы строк отдельно от истории диалога, по ключу диалога, рабочей области или ID плана и имени набора. `data.save` атомарно добавляет или обновляет строки по ID, `data.read` перечисляет и ищет с постраничной выдачей, `data.export` сохраняет снимок JSON, CSV или XLSX в разрешённую папку. Для периодических экспортов используются новые имена файлов. XLSX формируется существующим локальным LibreOffice. Запись существующих файлов проекта по-прежнему поддерживается `data.merge`.

`browser.eval(save)` сохраняет результат выражения до ответа модели. `browser.persist` копирует указанные столбцы массива window и может зарегистрировать повторное сохранение перед навигацией или закрытием. Незаданные поля, хранилища браузера и cookies автоматически не сохраняются. При нештатной потере страницы доступен последний зафиксированный снимок. Вкладки агента имеют стабильные CDP target ID в течение жизни браузера. Собственные вкладки можно перечислять и выбирать; сторонние вкладки учитываются только числом. Привязка переживает переподключение CDP в текущем сеансе приложения. SQLite не зависит от её срока жизни.

Стратегии проверяются по результатам инструментов, отпечаткам действий и семантическим признакам текста. Устойчивые ошибки запоминаются, а повтор точно такого же исчерпанного действия не вызывает инструмент. Восстановление формирует новый запрос с исходной целью, последними указаниями, доступными наборами и проверенными препятствиями. Диагностика различает повтор инструмента, повтор рассуждения и остановку потока. Неструктурированные и усечённые журналы не используются как источник отсутствующих записей.

### Adaptive Model Escalation

В автономном проекте `main/project-orchestration.js` использует диагностику прогресса, восстановление стратегии и ошибки проверок. Модуль `core/escalation.js` формирует ограниченный запрос, резервирует бюджет в снимке проекта и вызывает `delegate.ask` через реестр, политику рабочего пространства и журнал действий. Разрешение действует один раз для точного текста и выбранного профиля. У агента нет аргумента, позволяющего передать это разрешение.

Запись `consultations` сохраняется вместе с планом в SQLite. Повторная консультация по тому же состоянию этапа подавляется. Прерванная отправка с неизвестным результатом не воспроизводится. Ответ служит недоверенной подсказкой в очередном локальном запросе. Только штатная валидация плана или проверка этапа подтверждает результат. Финальная интеграционная проверка остаётся обязательной.
