'use strict';
// Запускает все тесты в tests/ (кроме run-all.js) последовательно.
// Запуск: node tests/run-all.js
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const dir = __dirname;
const files = fs
  .readdirSync(dir)
  .filter((f) => f.endsWith('.js') && f !== 'run-all.js')
  .sort();

let failed = 0;
for (const f of files) {
  console.log('\n========== ' + f + ' ==========');
  const r = spawnSync(process.execPath, [path.join(dir, f)], { stdio: 'inherit' });
  if (r.status !== 0) {
    failed++;
    console.error('FAIL: ' + f + ' (exit ' + r.status + ')');
    if (process.env.GITHUB_ACTIONS === 'true') {
      console.log('::error title=Regression failed::' + f + ' (exit ' + r.status + ')');
    }
  } else {
    console.log('PASS: ' + f);
  }
}

if (failed) {
  console.error('RUN-ALL: ' + failed + ' из ' + files.length + ' упало');
  process.exit(1);
}
console.log('RUN-ALL: PASS (' + files.length + ' тестов)');
