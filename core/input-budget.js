'use strict';

const maxTextBytes = 1024 * 1024;
const maxIpcBytes = 8 * 1024 * 1024;

function textError(text) {
  if (typeof text !== 'string' || !text.trim()) return 'Введите сообщение';
  if (text.length > maxTextBytes || Buffer.byteLength(text) > maxTextBytes) return 'Сообщение превышает защитный предел 1 МиБ.';
  return null;
}

function ipcError(payload) {
  try {
    if (Buffer.byteLength(JSON.stringify(payload) || '') > maxIpcBytes) return 'Запрос превышает защитный предел 8 МиБ вместе с историей и вложениями.';
  } catch { return 'Некорректный формат запроса'; }
  return null;
}

function providerContext(provider) {
  if (provider.contextSize) return provider.contextSize;
  if (!provider.url) return 32768;
  return new URL(provider.url).hostname === 'api.deepseek.com' ? 131072 : 32768;
}

function budgetError(used, limit) {
  return Object.assign(new Error('Входной бюджет модели превышен: примерно ' + used.toLocaleString('ru') +
    ' токенов при доступных ' + limit.toLocaleString('ru') + ' с учётом резерва ответа. Сократите вход, историю или увеличьте контекст.'),
  { code: 'INPUT_BUDGET' });
}

module.exports = { maxTextBytes, textError, ipcError, providerContext, budgetError };
