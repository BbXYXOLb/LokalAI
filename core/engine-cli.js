'use strict';
// CLI: управление движком без GUI.
//   engine-cli.js status | start | stop | status-json
const engine = require('./engine');

(async () => {
  const cmd = process.argv[2] || 'status';
  if (cmd === 'status' || cmd === 'status-json') {
    const s = await engine.status();
    if (cmd === 'status-json') process.stdout.write(JSON.stringify(s));
    else console.log(JSON.stringify(s, null, 2));
    return;
  }
  if (cmd === 'start') {
    const r = await engine.start();
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  if (cmd === 'stop') {
    const r = await engine.stop();
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  console.error('usage: engine-cli.js <status|start|stop>');
  process.exit(1);
})().catch((e) => {
  console.error('ERROR:', e && e.message ? e.message : e);
  process.exit(1);
});
