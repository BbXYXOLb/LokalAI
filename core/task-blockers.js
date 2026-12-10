'use strict';

const instructions = {
  approval: ['APPROVAL_REQUIRED', 'Разрешите точную операцию в карточке рабочей директории.', 'project-permissions'],
  terminal: ['TERMINAL_SCOPE', 'Предодобрите точную изолированную команду. Для чтения, поиска и правок используйте файловые инструменты.', 'project-permissions'],
  docker: ['DOCKER_UNAVAILABLE', 'Запустите Docker Desktop и дождитесь готовности Linux Engine.', 'project-permissions'],
  image: ['ANDROID_IMAGE_REQUIRED', 'Укажите ID установленного Docker-образа из docker image ls --no-trunc. SHA-256 дистрибутива Gradle относится к другому файлу.', 'project-permissions'],
  missingImage: ['DOCKER_IMAGE_MISSING', 'Проверьте, что согласованный ID присутствует в локальном Docker Engine.', 'project-permissions'],
  incompatible: ['DOCKER_IMAGE_INCOMPATIBLE', 'Подготовьте Linux-образ с инструментами сборки, SDK и кэшем нужных зависимостей.', 'project-permissions'],
  size: ['ANDROID_PROJECT_INPUT', 'Выберите точный список допустимых файлов проекта и повторно согласуйте команду.', 'project-permissions'],
  gradleDependencies: ['GRADLE_DEPENDENCIES', 'Проверьте доступ к репозиториям Gradle и согласуйте режим auto или online. Исходники менять не требуется.', 'project-plan'],
  androidLocalToolchain: ['ANDROID_LOCAL_TOOLCHAIN', 'Укажите установленный JDK и Android SDK в окружении LokalAI.', 'project-permissions'],
  androidLocalWrapper: ['ANDROID_LOCAL_WRAPPER', 'Проверьте Gradle Wrapper в корне проекта и права чтения на его файлы.', 'project-permissions'],
  test: ['INTEGRATION_TEST_REQUIRED', 'Настройте команду итоговой проверки. Для Android можно явно выбрать локальный Gradle Wrapper с ручным подтверждением.', 'project-plan'],
};

function blocker(kind, reason, { tool, permission, component, alternatives = [] } = {}) {
  const [code, action, settings] = instructions[kind];
  return { code, reason, tool, permission, component, action, settings, alternatives, autoRecover: false };
}

function blocked(details) {
  return Object.assign(new Error(details.reason), { code: details.code, blocker: details });
}

function refusalKey(name, response) {
  const code = response?.code;
  if (!response || response.ok || !code) return null;
  if (['android.gradle', 'android.readiness'].includes(name) &&
      ['ANDROID_IMAGE_REQUIRED', 'DOCKER_IMAGE_MISSING', 'DOCKER_IMAGE_INCOMPATIBLE'].includes(code)) return 'android-build-image';
  const terminal = /^(?:terminal\.run|project\.(?:run|test)|git\.)/.test(name);
  if (terminal && ['TERMINAL_SCOPE', 'APPROVAL_REQUIRED', 'TOOL_DENIED'].includes(code)) return 'terminal-policy';
  if (!response.blocker && !['APPROVAL_REQUIRED', 'APPROVAL_UNAVAILABLE', 'APPROVAL_DENIED', 'APPROVAL_ARGUMENTS', 'TOOL_DENIED'].includes(code)) return null;
  return name + ':' + code + ':' + (response.blocker?.permission || '');
}

module.exports = { blocker, blocked, refusalKey };
