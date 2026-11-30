# LokalAI — локальный AI-ассистент

LokalAI — «постоянная агентная оболочка» (дом) для локальной LLM на Windows.
Единый двойной клик запускает WSL2 + llama-server и открывает приложение, где агент
может вести диалог, работать с файлами, терминалами, браузером и MCP, хранить память и
задачи, а также самостоятельно разрабатывать и тестировать проекты — всё локально.

## Подсистемы
- **Движок** — автозапуск WSL2 (`Ubuntu-24.04`) и существующего `llama-server`
  (OpenAI-совместимый API на `127.0.0.1:8003`), управление загрузкой/выгрузкой модели.
- **GUI** — Electron, интерфейс на русском, чат со стримингом, мониторинг GPU.
- **Память** — SQLite: история диалогов, долговременные факты, незавершённые задачи.
- **Инструменты** — файловая система, терминалы Windows/Linux, Playwright-браузер, MCP.
- **Безопасность** — подтверждение опасных действий, изоляция (проект/браузер),
  защита от prompt-injection, защита от зацикливания. Агент не отключает защиту сам.
- **Надёжность** — работа в системном трее, кнопка экстренного стопа.
- **Telegram Remote Assistant** — отдельный worker-процесс (portable node,
  без Electron/GUI), доступ только из личного чата владельца. Токен бота —
  Windows DPAPI, автозапуск — Планировщик Windows, аварийный выключатель —
  GUI или `runtime\node\node.exe telegram\control.js disable`.

## Статус
См. `PROGRESS.md` (что сделано / что дальше) и `ARCHITECTURE.md` (проектирование).

## Требования
- Windows 10/11 + WSL2 Ubuntu-24.04 (уже настроен).
- NVIDIA-драйвер + CUDA (не трогаем).
- Node.js: используется **portable** в `runtime/node` (self-contained, без прав администратора).
- Движок llama.cpp: уже скомпилирован, **не пересобираем, не обновляем**.

## Запуск (MVP, Phase 1 — CLI)
```
runtime\node\node.exe core\engine-cli.js status   # состояние движка
runtime\node\node.exe core\engine-cli.js start    # загрузить модель (если не запущена)
runtime\node\node.exe core\llm-cli.js             # тестовый запрос к модели
runtime\node\node.exe core\engine-cli.js stop     # выгрузить модель
```

## Запуск (GUI, Phase 2+)
- Двойной клик по `launcher\LokalAI.bat` (или ярлык на рабочем столе).
- `npm run start` (после `npm install` для Electron).

## Модели и делегирование

В настольном приложении выберите локальную или OpenAI-совместимую главную модель и назначьте исполнителям разрешённые типы подзадач. [Настройка DeepSeek и LAN-узлов](MODEL_NETWORK_RU.md).

## Telegram Remote Assistant 0.2.0
- В панели Telegram доступны отдельные разрешения на веб-поиск, чтение публичных страниц, артефакты, общие диалоги и память.
- Каждый внешний HTTPS-запрос требует подтверждения. В общих диалогах настольный агент ограничен инструментом `text_stats`.
- Тесты с макетами: `node --test telegram/test/remote.test.js telegram/test/remote-upgrade.test.js`.

- Включение: GUI → dashboard → «Telegram» → User ID и токен бота, включить.
- Локальное управление: `runtime\node\node.exe telegram\control.js status|start|disable|identify`
- Данные: `data/telegram/`; токен — `%LOCALAPPDATA%\LokalAI-Telegram` (DPAPI).
  Подробности: PROGRESS.md и ARCHITECTURE.md §12.

## Структура
```
core/       ядро агента (чистый Node, тестируемо без Electron)
main/       Electron: окно, трей, IPC
telegram/   удалённый ассистент: worker, Bot API, security (тесты 18 PASS)
config/     конфигурация (config.json)
launcher/   ярлык / .bat
data/       данные: SQLite, профиль браузера, проекты, журнал ошибок (не в git)
tests/      модульные и интеграционные тесты
runtime/    portable Node.js (не в git)
```

## Документация
- `ARCHITECTURE.md` — модули, данные, безопасность, расширение.
- `PROGRESS.md` — журнал работ и точка возобновления.

## Безопасность
- Опасные действия требуют подтверждения в GUI.
- Файлы/браузер изолированы; агент не может отключить защиту без пользователя.
- Текст со страниц/файлов трактуется как данные, а не как инструкции.
