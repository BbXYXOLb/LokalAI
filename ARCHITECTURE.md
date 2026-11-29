# ARCHITECTURE — LokalAI

Проектирование «постоянной агентной оболочки». Этот файл — источник истины для
продолжения разработки после потери контекста.

## 1. Стек
- **GUI**: Electron (Node.js). UI — HTML/CSS/JS, язык интерфейса: русский.
- **Ядро агента**: чистые Node.js-модули в `core/` (тестируются без Electron).
- **SQLite**: `better-sqlite3` — история, долговременная память, задачи (Phase 3+).
- **Терминалы**: `node-pty` (интерактив) + `child_process` (одноразовые команды).
- **Браузер**: `playwright` — изолированный профиль в `data/browser`.
- **MCP**: `@modelcontextprotocol/sdk` (клиент) для внешних MCP-серверов.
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

## 4. Память (core/{conversation,memory,tasks}.js) — SQLite `data/lokalai.sqlite`
- `conversations(id,title,created,updated)` / `messages(id,conv_id,role,content,ts,meta)`.
- `memory(id,kind,text,importance,created)` — долговременные факты; поиск по ключевым словам
  (без эмбеддингов — не тянем вторую модель).
- `tasks(id,title,status,context,steps_json,updated)` — незавершённые задачи → resume.

## 5. Агентный цикл (core/agent.js)
- plan → tool call → observe → повтор, до выполнения или лимита.
- Инструменты описаны JSON-Schema (function calling, `/v1` `tools`).
- Остановка по: `finish`, `maxAgentSteps`, экстренный стоп, loop-guard.
- Каждое действие логируется; незавершённое состояние сохраняется в `tasks`.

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
- `browser.js` — open/goto/click/type/fill/screenshot/eval (playwright, `data/browser`).
- `mcp.js` — подключение к MCP-серверам (stdio/http); их инструменты добавляются в registry.
- `project.js` — create/run/test проекта (npm/python), запуск тестов в песочнице.
- Формат инструмента: `{ name, description, inputSchema, run() }`.

## 9. GUI (main/*, renderer)
- Окно: чат, дашборд мониторинга (VRAM/temp/ctx/tok/s), панель задач, настройки.
- **Tray**: показать/скрыть, статус модели, экстренный стоп, выход.
- **Экстренный стоп** — останавливает цикл и (опц.) выгружает модель.
- IPC: `preload.js` → `contextBridge` → безопасные каналы (`ipcRenderer.invoke/on`),
  `contextIsolation=true`, `nodeIntegration=false`.

## 10. Данные и конфиг
- `config/config.json` — пути, API, лимиты, safety, MCP-серверы.
- `data/` — SQLite, профиль браузера, проекты, логи (в `.gitignore`).

## 11. Расширение
- Новый инструмент = файл в `core/tools/` + запись в registry (+ виджет UI при необходимости).
- Новый MCP-сервер = строка в `config.mcp.servers` → `mcp.js` подхватит инструменты.
- Новый модуль ядра = файл в `core/` + тест в `tests/`.

## 12. Roadmap
- Phase 0: разведка ✅
- Phase 1: фундамент — config, engine (wsl+local), monitor, llm-клиент, CLI-проверка ✅
- Phase 1.5: supervisor (watchdog) + mock-тесты жизненного цикла ✅
- Phase 2: GUI (Electron) + чат + трей + ярлык (текущая)
- Phase 3: память/история/задачи (SQLite) + loop-guard
- Phase 4: инструменты (fs/terminal/browser/MCP/project) + агентный цикл
- Phase 5: безопасность/подтверждения, изоляция, electron-builder, дашборд

## 13. Конвенции
- Ядро не импортирует Electron; Electron импортирует ядро.
- I/O-ошибки — в `data/*.log` + события в GUI.
- Тесты в `tests/`, запуск `node tests/run-all.js`.
- Точки входа CLI: `core/engine-cli.js`, `core/llm-cli.js`.
