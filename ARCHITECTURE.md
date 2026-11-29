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

**Логика:**
- `start()`: (1) если `http://127.0.0.1:8003/health` → `ok` и `reuseIfRunning` → **переиспользовать**
  (модель ~12 GiB в VRAM, не грузить дважды); (2) иначе в WSL
  `PI2_*=... setsid <script> > <log> 2>&1 & echo $! > <pidfile>` (отцепить от tty);
  (3) поллинг `/health` до `ok` (timeout `readyTimeoutSec`), следим за логом.
- `stop()`: `kill -TERM <pid>` из pidfile (скрипт делает `exec`, pid = llama-server),
  ждать закрытия порта; фолбэк `pkill -f 'llama-server --model <model>'`.
- `status()`: `{ running, modelLoaded, ctx, vramUsedMib, tempC, utilPct, tokPerSec }`
  из `/health` + `nvidia-smi` + `/metrics`.
- **Не пересобираем** llama.cpp, **не меняем** драйверы.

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
- Phase 1: фундамент — config, engine, monitor, llm-клиент, CLI-проверка (текущая)
- Phase 2: GUI (Electron) + чат + трей + ярлык
- Phase 3: память/история/задачи (SQLite) + loop-guard
- Phase 4: инструменты (fs/terminal/browser/MCP/project) + агентный цикл
- Phase 5: безопасность/подтверждения, изоляция, electron-builder, дашборд

## 13. Конвенции
- Ядро не импортирует Electron; Electron импортирует ядро.
- I/O-ошибки — в `data/*.log` + события в GUI.
- Тесты в `tests/`, запуск `node tests/run-all.js`.
- Точки входа CLI: `core/engine-cli.js`, `core/llm-cli.js`.
