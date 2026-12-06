'use strict';

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

function buildVersion(source, channel, count) {
  const match = /^(\d+\.\d+\.\d+)(?:-(?:rc|nightly)\.\d+)?$/.exec(source);
  if (!match || !['rc', 'nightly'].includes(channel) || !Number.isSafeInteger(count) || count < 2) throw new Error('Invalid release version');
  return match[1] + '-' + channel + '.' + count;
}

function stamp(channel, tag) {
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const stable = channel === 'stable';
  const files = ['package.json', 'package-lock.json', 'config/config.json'];
  const [pkg, lock, config] = files.map((name) => JSON.parse(fs.readFileSync(name, 'utf8')));
  const count = Number(execFileSync('git', ['rev-list', '--first-parent', '--count', 'HEAD'], { encoding: 'utf8' }).trim());
  const version = stable ? pkg.version : buildVersion(pkg.version, channel, count);
  if (stable && (!/^\d+\.\d+\.\d+$/.test(version) || tag !== 'v' + version)) throw new Error('Stable tag must match the stable source version');
  pkg.version = lock.version = lock.packages[''].version = config.app.version = version;
  if (!stable) config.updates = { ...config.updates, channel };
  for (const [index, document] of [pkg, lock, config].entries()) fs.writeFileSync(files[index], JSON.stringify(document, null, 2) + '\n');
  fs.appendFileSync(process.env.GITHUB_OUTPUT, 'version=' + version + '\ntag=v' + version + '\nsha=' + sha + '\n');
}
if (require.main === module) stamp(process.argv[2], process.argv[3]);
module.exports = { buildVersion };
