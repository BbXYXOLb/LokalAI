'use strict';

const { randomUUID } = require('node:crypto');

const messages = {
  'ipc': 'Не удалось обменяться данными с приложением. Повторите отправку.',
  'submission': 'Не удалось подготовить запуск проекта.',
  'workspace': 'Рабочая директория этого чата недоступна. Проверьте привязку и разрешения в разделе «Проекты».',
  'database': 'Не удалось прочитать или сохранить состояние проекта. Проверьте доступ к базе SQLite.',
  'external-planner': 'Внешний планировщик недоступен. Проверьте подключение и разрешение передачи данных проекта.',
  'local-planner': 'Локальная модель не смогла построить план. Проверьте подключение к движку.',
  'plan-generation': 'Ответ планировщика прерван до завершения плана.',
  'plan-validation': 'План модели не прошёл проверку. Проверьте JSON, зависимости и критерии завершения.',
  'stage-start': 'Не удалось получить доступ к файлам, нужным для начала этапа.',
  'stage-execution': 'Работа над этапом остановлена. Проверьте доступ к инструментам и состояние проекта.',
  'stage-verification': 'Результат этапа не прошёл обязательную проверку.',
  'started': 'Выполнение проекта было прервано. Проверьте этапы и контрольные точки.',
  'recovery': 'Не удалось восстановить или изменить сохранённый план.',
};
const workspaceMessages = {
  ANDROID_POLICY_SAVE_FAILED: 'Не удалось сохранить разрешения Android. Проверьте права записи в каталог данных LokalAI.',
  ANDROID_POLICY_INVALID: 'Проверьте значения разрешений Android для выбранного проекта.',
  ANDROID_POLICY_IMAGE_INVALID: 'Укажите ID Docker-образа в формате sha256: и 64 строчных шестнадцатеричных символов.',
  ANDROID_POLICY_IMAGE_REQUIRED: 'Для изолированного эмулятора укажите ID Docker-образа. Другие разрешения Android можно сохранить отдельно.',
  WORKSPACE_BINDING_CHANGED: 'Выбрана другая рабочая директория. Для продолжения откройте исходную директорию задачи.',
  WORKSPACE_UNREGISTERED: 'Привязанная рабочая директория удалена из списка проектов.',
  WORKSPACE_MISSING: 'Рабочая директория проекта отсутствует на диске.',
  WORKSPACE_INVALID: 'Рабочая директория заменена, является ссылкой или больше не является каталогом.',
  WORKSPACE_PERMISSION: 'Недостаточно прав для доступа к рабочей директории.',
  WORKSPACE_TERMINAL_REQUIRED: 'Для командной проверки требуется рабочая директория с разрешением терминала.',
  SANDBOX_MISSING: 'Каталог встроенной песочницы отсутствует на диске.',
  SANDBOX_INVALID: 'Путь встроенной песочницы указывает на ссылку или на объект, который не является каталогом.',
};
const codes = new Set([...Object.keys(workspaceMessages), 'EACCES', 'EPERM', 'ENOENT', 'ACCESS_DENIED', 'ENOSPC', 'ERR_SQLITE_ERROR',
  'APPROVAL_REQUIRED', 'APPROVAL_UNAVAILABLE', 'APPROVAL_DENIED', 'APPROVAL_ARGUMENTS', 'TERMINAL_SCOPE', 'SQLITE_BUSY', 'SQLITE_READONLY', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'SQLITE_CORRUPT', 'STALE_RUNTIME', 'INVALID_PLAN', 'PROJECT_BUDGET', 'ENGINE_AUTH_REQUIRED', 'INPUT_BUDGET', 'PROJECT_PLAN_EXISTS', 'PROJECT_FILE_INVALID', 'GRADLE_DEPENDENCIES', 'PROCESS_CANCELLED', 'PROJECT_NO_PROGRESS', 'SEMANTIC_LOOP', 'LLM_HTTP_ERROR',
  'LLM_GENERATION_BUDGET', 'LLM_TOOL_ARGUMENTS', 'LLM_CONNECT_TIMEOUT', 'LLM_IDLE_TIMEOUT', 'LLM_TOTAL_TIMEOUT', 'LLM_STREAM_CLOSED', 'LLM_SERVER_ERROR', 'LLM_REASONING_LIMIT']);

function report(error, phase, { convId, taskId } = {}) {
  const err = error instanceof Error ? error : new Error('Rejected operation');
  const code = codes.has(err.code) ? err.code : null;
  if (workspaceMessages[code]) phase = 'workspace';
  if (code?.includes('SQLITE') || code === 'ENOSPC') phase = 'database';
  const http = Number(err.httpStatus ?? (/\bHTTP\s+(\d{3})\b/i.exec(err.message)?.[1]));
  const httpStatus = Number.isInteger(http) && http >= 400 && http <= 599 ? http : null;
  // Never export arbitrary server bodies, SQL, prompts, absolute paths or exception messages.
  // Keep source locations from trusted application directories, Node and the test runner.
  const stack = String(err.stack || '').split('\n').slice(1).flatMap((line) => {
    const frame = /(?:^|[\s(/\\])((?:core|main|renderer|tests)[/\\][\w./\\-]+\.(?:[cm]?js)|node:internal\/[\w/.-]+):(\d+):(\d+)\)?$/.exec(line);
    return frame ? ['    at ' + frame[1].replace(/\\/g, '/') + ':' + frame[2] + ':' + frame[3]] : [];
  }).slice(0, 24).join('\n');
  if (!Object.hasOwn(messages, phase)) phase = 'submission';
  const reason = ['missing-stage-coverage', 'length', 'repetition', 'aborted', 'llm-error', 'generation-loop', 'semantic-loop', 'max-steps', 'output-limit',
    'workspace-permission', 'approval-required', 'same-action-repeated', 'action-cycle'].includes(err.stopReason) ? err.stopReason : null;
  const planField = phase === 'plan-validation' && /^(?:JSON|decisions|tasks(?:\[\d{1,2}\])?(?:\.(?:files|artifacts|criteria|dependencies|id|model|title|goal|inputs|contracts|covers|priority|weight|discovery|context|output|steps|optionalResearch)(?:\[\d{1,2}\])?(?:\.(?:path|type|text|kind))?)?)$/.test(err.field)
    ? err.field : null;
  const id = randomUUID();
  const names = new Set(['Error', 'SyntaxError', 'TypeError', 'RangeError', 'AbortError']);
  const exception = names.has(err.name) ? err.name : 'Error';
  const operation = ['project.submit', 'project.inventory', 'baseline.read', 'baseline.write'].includes(err.operation) ? err.operation : null;
  const path = operation?.startsWith('baseline.') && typeof err.projectFile === 'string' && err.projectFile.length <= 240 &&
    err.projectFile.split('/').every((part) => /^[\p{L}\p{N}_ -][\p{L}\p{N}_. -]*$/u.test(part))
    ? err.projectFile.replace(/[^/]*(?:secret|password|token|api[_-]?key|keystore)[^/]*/giu, '[скрыто]') : null;
  const approval = code?.startsWith('APPROVAL_') || code === 'TERMINAL_SCOPE';
  const cancelInitiator = ['connect-timeout', 'idle-timeout', 'total-timeout', 'project-deadline', 'stage-pause', 'project-control', 'reasoning-guard', 'caller'].includes(err.cancelInitiator) ? err.cancelInitiator : null;
  const stalled = new Map([
    ['permission', 'Доступ к операции запрещён. Проверьте права проекта и инструмента.'],
    ['syntax', 'Команда содержит неподдерживаемый синтаксис. Используйте executable и массив args.'],
    ['arguments', 'Модель передаёт аргументы, не соответствующие схеме инструмента.'],
    ['repeated', 'Повторные действия вернули уже известные данные.'],
    ['unavailable', 'Модель запрашивает недоступный инструмент. Проверьте права проекта и политику инструментов.'],
    ['docker-create', 'Docker не создал контейнер. Команда проекта не запускалась.'],
    ['timeout', 'Инструмент превысил отведённое время.'],
    ['tool-error', 'Инструменты возвращают ошибки. Проверьте коды отказов.'],
    ['no-action', 'Ответы модели не содержат действий для выполнения критериев.'],
    ['no-new-data', 'Действия не дали новых подтверждённых данных.'],
  ]);
  const detail = {
    STALE_RUNTIME: 'Состояние уже изменено. Откройте актуальную версию задачи.',
    PROCESS_CANCELLED: 'Команда остановлена. Журнал и контрольная точка сохранены.',
    GRADLE_DEPENDENCIES: 'Gradle не смог получить зависимости. Проверьте кэш и доступ к репозиториям.',
    SEMANTIC_LOOP: 'После перепланирования агент повторил исчерпанную стратегию. Сохранённые данные доступны через data.read.',
    PROJECT_NO_PROGRESS: (stalled.get(err.progressCause) || 'Нет подтверждённого прогресса.') +
      ' Контрольные точки сохранены. Откройте «Диагностика прогресса» в этапе.',
    LLM_GENERATION_BUDGET: phase === 'plan-generation' ? 'План не поместился в ответ. Проверьте лимиты генерации и остаток бюджета проекта.' : 'Лимит ответа исчерпан внутри вызова. Незавершённая партия не исполнялась. Проверьте максимум ответа проекта, резерв генерации и остаток бюджета.',
    LLM_TOOL_ARGUMENTS: 'Не удалось разобрать вызов. Партия не исполнялась. Причина указана в диагностике запросов этапа.',
    LLM_CONNECT_TIMEOUT: 'Истекло время подключения к модели.',
    LLM_IDLE_TIMEOUT: 'Модель перестала передавать данные.',
    LLM_TOTAL_TIMEOUT: 'Истекло общее время генерации.',
    LLM_STREAM_CLOSED: 'Поток модели оборвался до завершения ответа.',
    LLM_SERVER_ERROR: 'Сервер модели сообщил об ошибке во время генерации.',
    LLM_REASONING_LIMIT: 'Защита остановила рассуждение без полезного ответа.',
    LLM_HTTP_ERROR: 'Сервер модели отклонил запрос.',
  }[code];
  const missingStages = reason === 'missing-stage-coverage' && Array.isArray(err.value?.missingStages)
    ? err.value.missingStages.filter(n=>Number.isSafeInteger(n) && n>0 && n<=12).slice(0,12) : [];
  const message = (missingStages.length && 'Исполняемые задачи не покрывают пункты ТЗ ' + missingStages.join(', ') + '.') || detail || workspaceMessages[code] ||
    (reason === 'generation-loop' ? 'В потоке генерации повторяется текст. Варианты восстановления исчерпаны.' :
      ['same-action-repeated', 'action-cycle'].includes(reason) ? 'Обнаружен цикл повторных действий инструментов.' : null) || (approval ? 'Для продолжения проверьте разрешения проекта и повторите этап или проверку.' :
    code === 'PROJECT_PLAN_EXISTS' ? 'В чате уже есть план. Продолжите его или отмените в панели «План проекта», чтобы начать новый.' :
    operation === 'baseline.read' && code === 'ENOENT' ? 'Объявленный входной файл отсутствует.' :
    operation === 'baseline.read' && code === 'ACCESS_DENIED' ? 'Чтение входного файла запрещено политикой проекта.' :
    operation === 'baseline.write' && code === 'ACCESS_DENIED' ? 'Создание или редактирование артефакта запрещено политикой проекта.' :
    code === 'PROJECT_FILE_INVALID' ? 'Для этапа нужен обычный файл до 1 МБ в рабочей директории.' :
    code === 'INPUT_BUDGET' ? 'Промпт превышает доступный контекст модели с учётом резерва ответа.' :
    code === 'ENGINE_AUTH_REQUIRED' ? 'Проверьте API-ключ llama-server в настройках активного профиля.' :
    code === 'PROJECT_BUDGET' ? 'Исчерпан общий бюджет токенов проекта.' : messages[phase]);
  return { id, component: phase === 'ipc' ? 'Electron IPC' : phase === 'workspace' ? 'Workspace Manager' :
    phase === 'database' ? 'SQLite' : 'Task Orchestrator', phase,
    taskId: typeof taskId === 'string' && /^[a-f0-9-]{36}$/i.test(taskId) ? taskId : id,
    convId: Number.isSafeInteger(convId) ? convId : null, exception, code, httpStatus, reason, ...(missingStages.length ? {missingStages} : {}), cancelInitiator, planField, ...(operation ? { operation } : {}), ...(path ? { path } : {}), at: Date.now(), stack,
    message: message + (path ? ' Файл «' + path + '».' : '') + (planField ? ' Поле: ' + planField + '.' : '') + (httpStatus ? ' HTTP ' + httpStatus + '.' : '') };
}

module.exports = { report };
