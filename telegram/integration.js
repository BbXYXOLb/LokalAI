'use strict';

function startTelegramIntegration(settings = require('./settings')) {
  if (!settings.read().enabled) return false;
  settings.launch();
  return true;
}

module.exports = { startTelegramIntegration };
