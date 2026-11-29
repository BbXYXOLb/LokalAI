# PROGRESS — LokalAI
Журнал работ и точка возобновления (пере-читай после потери контекста/перезапуска).

## Фазы
- [x] Phase 0 — Разведка окружения
- [x] Phase 1 — Фундамент (engine, monitor, llm, CLI)
- [x] Phase 1.5 — Supervisor (watchdog) + mock-тесты жизненного цикла
- [x] Phase 2 — GUI (Electron) + чат + трей + ярлык
- [x] Phase 3 — Память/история/задачи (SQLite) + loop-guard
- [ ] Phase 4 — Инструменты (fs/terminal/browser/MCP/project) + агентный цикл  ← ТЕКУЩАЯ
- [ ] Phase 5 — Безопасность/подтверждения, изоляция, electron-builder, дашборд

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
      keepRecent), `planSplit` и промт суммаризации.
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
      (29 проверок), `tests/compress-mock.js` (20), `tests/db-mock.js` (28,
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

## Как возобновить
1. Прочитать `ARCHITECTURE.md` и этот файл.
2. Проверить движок: `runtime\node\node.exe core\engine-cli.js status`.
3. Проверить supervisor: `runtime\node\node.exe core\supervisor-cli.js status`.
4. Прогнать тесты (мокрого цикла, реальный сервер НЕ трогают):
   `runtime\node\node.exe tests\run-all.js`.
5. GUI-смок (реальный сервер НЕ трогает, только запрос к модели):
   `node_modules\electron\dist\electron.exe . --smoke-test --chat-smoke`.
6. Headless UI-проверка (нужен реальный движок с загруженной моделью!):
   `node_modules\electron\dist\electron.exe . --ui-verify`, затем СРАЗУ
   (файл-снапшот ещё на месте) `--ui-verify-restore`.
7. Выполнить неотмеченные пункты текущей фазы, затем переходить к следующей.
8. **Правило:** реальный llama-server не останавливать без подтверждения;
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
