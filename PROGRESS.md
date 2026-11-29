# PROGRESS — LokalAI
Журнал работ и точка возобновления (пере-читай после потери контекста/перезапуска).

## Фазы
- [x] Phase 0 — Разведка окружения
- [x] Phase 1 — Фундамент (engine, monitor, llm, CLI)
- [x] Phase 1.5 — Supervisor (watchdog) + mock-тесты жизненного цикла
- [ ] Phase 2 — GUI (Electron) + чат + трей + ярлык  ← ТЕКУЩАЯ
- [ ] Phase 3 — Память/история/задачи (SQLite) + loop-guard
- [ ] Phase 4 — Инструменты (fs/terminal/browser/MCP/project) + агентный цикл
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

## Как возобновить
1. Прочитать `ARCHITECTURE.md` и этот файл.
2. Проверить движок: `runtime\node\node.exe core\engine-cli.js status`.
3. Проверить supervisor: `runtime\node\node.exe core\supervisor-cli.js status`.
4. Прогнать тесты (мокрого цикла, реальный сервер НЕ трогают):
   `runtime\node\node.exe tests\lifecycle-mock.js` и `tests\supervisor-mock.js`.
5. Выполнить неотмеченные пункты текущей фазы, затем переходить к следующей.
6. **Правило:** реальный llama-server не останавливать без подтверждения;
   остановки/рестарты — только через mock-режим движка.

## Чangelog
- 2026-11-29: Phase 0 завершён; создан каркас проекта, docs, конфиг, portable Node.
- 2026-11-29: Phase 1 завершена: engine (WSL), monitor, llm-клиент, CLI; коммит `f4b5c26`.
- 2026-11-29: Phase 1.5: supervisor (watchdog, без LLM), локальный режим engine
  для mock-тестов, mock-сервер, тесты жизненного цикла PASS. Инцидент: при тесте
  `stop` был остановлен реальный server (агент = сам этот движок) — теперь есть
  правило и инфраструктура для безопасных тестов.
