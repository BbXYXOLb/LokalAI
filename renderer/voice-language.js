'use strict';

(function expose() {
  const normalize = (text) => text.normalize('NFKC').toLocaleLowerCase('ru').replaceAll('ё', 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

  function wakeCommand(text, names) {
    const input = text.trim();
    const words = [...input.matchAll(/[\p{L}\p{N}]+/gu)];
    const candidates = names.map(normalize).filter(Boolean).map((name) => name.split(' ')).sort((a, b) => b.length - a.length);
    for (const candidate of candidates) {
      if (!candidate.every((word, index) => words[index] && normalize(words[index][0]) === word)) continue;
      const last = words[candidate.length - 1];
      return input.slice(last.index + last[0].length).replace(/^[\s,:.!?»”"—-]+/u, '');
    }
    return null;
  }

  function control(text) {
    switch (normalize(text)) {
      case 'запусти модель': case 'запусти нейросеть': return 'engine-start';
      case 'останови модель': case 'выгрузи модель': return 'engine-stop';
      case 'перезапусти модель': return 'engine-restart';
      case 'проверь модель': case 'проверь соединение с моделью': return 'engine-check';
      case 'останови озвучивание': case 'замолчи': case 'stop speaking': return 'silence';
      case 'останови задачу': case 'останови выполнение': case 'stop task': return 'stop';
      case 'пауза': case 'приостанови задачу': case 'pause task': return 'pause';
      case 'продолжай': case 'продолжи задачу': case 'resume task': return 'continue';
      case 'сколько осталось': case 'текущий прогресс': case 'активный этап': case 'progress': return 'progress';
      case 'фоновые задачи': case 'перечисли фоновые задачи': case 'background tasks': return 'tasks';
      case 'сообщи об ошибках': case 'какие ошибки': return 'errors';
      case 'создай новый чат': case 'новый чат': case 'new chat': return 'new';
      case 'покажи план': case 'что ты собираешься делать': case 'show plan': return 'plan';
      case 'выключи микрофон': case 'mute microphone': return 'mute';
      case 'нет я имел в виду другое': return 'correct';
      default: return null;
    }
  }

  function quiet(from, to, now = new Date()) {
    if (!from || !to || from === to) return false;
    const time = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
    return from < to ? time >= from && time < to : time >= from || time < to;
  }

  if (typeof module !== 'undefined') module.exports = { normalize, wakeCommand, control, quiet };
  else window.VoiceLanguage = { normalize, wakeCommand, control, quiet };
})();
