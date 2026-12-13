'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProcessJobs } = require('../core/process-jobs');

test('managed processes stream large logs, deduplicate, stop and retain recoverable metadata', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lokalai-jobs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const jobs = createProcessJobs(dir);
  const run = (script, opts) => jobs.run(process.execPath, ['-e', script], opts);
  let live;
  const started = new Promise((resolve) => { live = resolve; });
  const resultPromise = run('console.log("start"); setTimeout(() => console.log("x".repeat(90000) + "end"), 350)', {
    key: 'one', preview: 512, onProgress(job) { if (job.status === 'running') live(job); },
  });
  const current = await started;
  assert.equal(jobs.describe(current.id).status, 'running');
  assert.equal((await run('', { key: 'one' })).reason, 'process-already-running');
  const result = await resultPromise;
  assert.equal(result.exit, 0);
  assert.match(result.stdout, /^start/);
  assert.match(result.stdout, /end\s*$/);
  let offset = 0;
  let length = 0;
  for (;;) {
    const page = jobs.output(result.jobId, 'stdout', offset);
    if (page.next === offset) break;
    length += Buffer.from(page.data, 'base64').length;
    offset = page.next;
  }
  assert.ok(length > 90000);
  assert.equal(createProcessJobs(dir).describe(result.jobId).status, 'done');
  const controller = new AbortController();
  const stopped = await run('setInterval(() => {}, 1000)', { signal: controller.signal,
    onProgress(job) { if (job.status === 'running') controller.abort(); } });
  assert.equal(stopped.reason, 'cancelled');
  assert.equal((await run('setInterval(() => {}, 1000)', { timeout: 100 })).reason, 'execution-timeout');
  fs.writeFileSync(path.join(dir, current.id + '.json'), JSON.stringify({ ...current, status: 'running' }));
  assert.equal(createProcessJobs(dir).describe(current.id).status, 'interrupted');
});
