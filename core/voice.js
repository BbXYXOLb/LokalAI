'use strict';

const defaults = Object.freeze({
  name: 'Квен', aliases: '', language: 'ru', port: 8178, wake: false, background: false,
  sensitivity: 50, pauseMs: 850, speak: false, voice: '', rate: 1, volume: 0.8, microphone: '',
  notifications: [], quietFrom: '', quietTo: '',
});
const notificationTypes = ['accepted', 'started', 'stage', 'error', 'approval', 'paused', 'done'];

function settings(input = {}) {
  const values = { ...defaults, ...input };
  for (const [key, limit] of Object.entries({ name: 40, aliases: 240, voice: 300, microphone: 300 })) {
    if (typeof values[key] !== 'string' || values[key].length > limit) throw new Error('Проверьте поле ' + key);
  }
  if (!values.name.trim() || !['ru', 'en', 'auto'].includes(values.language)) throw new Error('Укажите имя и язык распознавания');
  for (const key of ['wake', 'background', 'speak']) {
    if (typeof values[key] !== 'boolean') throw new Error('Проверьте настройку ' + key);
  }
  for (const [key, min, max] of [
    ['port', 1024, 65535], ['sensitivity', 0, 100], ['pauseMs', 300, 2400], ['rate', 0.6, 1.8], ['volume', 0, 1],
  ]) {
    if (!Number.isFinite(values[key]) || values[key] < min || values[key] > max ||
        (['port', 'pauseMs', 'sensitivity'].includes(key) && !Number.isInteger(values[key]))) throw new Error('Проверьте число ' + key);
  }
  if (!Array.isArray(values.notifications) || !values.notifications.every((entry) => notificationTypes.includes(entry))) {
    throw new Error('Проверьте категории уведомлений');
  }
  for (const key of ['quietFrom', 'quietTo']) {
    if (typeof values[key] !== 'string' || (values[key] && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(values[key]))) throw new Error('Проверьте тихие часы');
  }
  return Object.fromEntries(Object.keys(defaults).map((key) => [key, values[key]]));
}

const maxAudioBytes = 32_000 * 25 + 44;

async function transcribe(bytes, preferences, { signal, transport = fetch } = {}) {
  const audio = Buffer.from(bytes);
  if (audio.length < 46 || audio.length > maxAudioBytes || audio.toString('ascii', 0, 4) !== 'RIFF' ||
      audio.toString('ascii', 8, 12) !== 'WAVE' || audio.readUInt32LE(24) !== 16000) throw new Error('Ожидается короткая запись WAV 16 кГц');
  const body = new FormData();
  body.append('file', new Blob([audio], { type: 'audio/wav' }), 'voice.wav');
  body.append('response_format', 'json');
  body.append('language', preferences.language);
  const timeout = AbortSignal.timeout(35000);
  const response = await transport('http://127.0.0.1:' + preferences.port + '/inference',
    { method: 'POST', body, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!response.ok || !response.body) throw new Error('Модуль распознавания вернул ошибку');
  let result = '';
  let size = 0;
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 16000) throw new Error('Слишком большой ответ распознавания');
    result += decoder.decode(chunk, { stream: true });
  }
  const parsed = JSON.parse(result + decoder.decode());
  if (typeof parsed.text !== 'string') throw new Error('Некорректный ответ распознавания');
  return parsed.text.trim().slice(0, 3000);
}

module.exports = { settings, defaults, transcribe, maxAudioBytes, notificationTypes };
