'use strict';
// CLI над supervisor: run (фоновый watchdog), on/off (желаемое состояние), status.
const sup = require('./supervisor');
const [cmd] = process.argv.slice(2);

(async () => {
  try {
    if (cmd === 'run') {
      await sup.run();
      return;
    }
    if (cmd === 'on') {
      await sup.desiredOn();
      console.log('desired: ON');
      return;
    }
    if (cmd === 'off') {
      await sup.desiredOff();
      console.log('desired: OFF');
      return;
    }
    console.log(JSON.stringify(await sup.status(), null, 2));
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  }
})();
