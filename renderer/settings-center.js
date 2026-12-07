'use strict';

window.SettingsCenter = (() => {
  const categories = [
    ['general', 'Общие', '#window-settings,#settings-content article:has(#win-min)', []],
    ['voice', 'Голосовой ассистент', '#voice-settings', []],
    ['models', 'Модели и движки', '#settings-content article:has(#btn-load)', [['providers', 'Управление моделями', 'llama.cpp ollama gguf контекст движок запуск соединение']]],
    ['generation', 'Параметры генерации', '', [['generation', 'Контекст и генерация', 'temperature top p top k min p repeat penalty reasoning thinking seed cache профили компрессия токены']]],
    ['autonomy', 'Автономность', '#intent-settings', [['project-plan', 'Планирование и оркестрация', 'бюджет шаги повтор параллельность контрольные точки прогресс восстановление'], ['agents', 'Лимиты агента', 'шаги запросы']]],
    ['tools', 'Инструменты и интеграции', '#browser-settings,#remote-settings,#document-setup-card', [['tools', 'Инструменты и политики', 'терминал файлы git веб поиск mcp'], ['telegram', 'Telegram', 'бот токен помощник']]],
    ['projects', 'Проекты и разрешения', '', [['project-permissions', 'Рабочие директории', 'права чат чтение редактирование команды sandbox проекты']]],
    ['android', 'Android', '', [['project-permissions', 'Проектные разрешения Android', 'sdk jdk gradle adb docker apk эмулятор']]],
    ['providers', 'Внешние модели', '', [['providers', 'Провайдеры и делегирование', 'DeepSeek OpenAI ключ API лимиты проверка']]],
    ['data', 'Память и данные', '', [['memory', 'Долговременная память', 'записи'], ['projects', 'Хранилище проектов', 'файлы'], ['updates', 'Резервная копия и откат', 'восстановление']]],
    ['privacy', 'Безопасность и конфиденциальность', '', [['project-permissions', 'Доступ к файлам и передача данных', 'проект разрешения сеть'], ['tools', 'Подтверждения и изоляция', 'терминал опасные команды'], ['logs', 'Журналы', 'безопасность диагностика']]],
    ['performance', 'Производительность и диагностика', '#settings-content article:has(#diagnostic-verbose)', [['logs', 'Диагностические журналы', 'контекст cpu ram gpu vram prompt cache скорость']]],
    ['updates', 'Обновления', '#settings-content article:has(#updates-current)', []],
    ['about', 'О программе', '', []],
  ];
  const normalize = (text) => text.toLocaleLowerCase('ru').replaceAll('ё', 'е');
  function matches(text, query) {
    return normalize(query).trim().split(/\s+/).every((word) => normalize(text).includes(word));
  }
  let select;
  function mount({ navigate, version, catalog = [] }) {
    const nav = document.querySelector('#settings-categories');
    const body = document.querySelector('#settings-content');
    const search = document.querySelector('#settings-search');
    let active = 'general';
    const sections = categories.map(([id, name, selector, links]) => {
      const section = document.createElement('section');
      const heading = document.createElement('h2');
      heading.textContent = name;
      section.append(heading);
      if (selector) for (const card of body.querySelectorAll(selector)) section.append(card);
      for (const [page, label, keywords] of links) {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.search = keywords;
        button.textContent = label;
        button.onclick = () => page === 'updates' ? choose(page) : navigate(page);
        section.append(button);
      }
      if (id === 'about') {
        const about = document.createElement('p');
        about.textContent = 'LokalAI ' + version + ' · Electron';
        section.append(about);
      }
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = name;
      button.onclick = () => choose(id);
      nav.append(button);
      body.append(section);
      return { id, section, button };
    });
    function draw() {
      const query = search.value.trim();
      for (const { id, section, button } of sections) {
        const fields = catalog.filter((entry) => entry.category === id)
          .map(({ key, title, description }) => [key, title, description].join(' ')).join(' ');
        const text = section.textContent + ' ' + fields + ' ' + Array.from(section.querySelectorAll('[data-search]'), (item) => item.dataset.search).join(' ');
        section.hidden = query ? !matches(text, query) : id !== active;
        button.setAttribute('aria-pressed', String(!query && id === active));
      }
      const result = document.querySelector('#settings-no-results');
      result.hidden = sections.some(({ section }) => !section.hidden);
    }
    function choose(id) {
      active = id;
      search.value = '';
      draw();
    }
    const empty = document.createElement('p');
    empty.id = 'settings-no-results';
    empty.textContent = 'Настройки не найдены.';
    body.append(empty);
    select = choose;
    search.addEventListener('input', draw);
    draw();
  }
  return { mount, matches, choose: (id) => select?.(id) };
})();
