'use strict';

const path = require('node:path');
const fs = require('node:fs');
const win = process.platform === 'win32';
const bin = name => 'bin/' + name + (win ? '.exe' : '');

// No model-supplied paths. Inspect only JDK markers, never return directory contents.
function jdks() {
  const found = new Map();
  function add(raw, trustedRoot) {
    if (!raw || !path.isAbsolute(raw) || (win && !/^[a-z]:[\\/]/i.test(raw))) return;
    try {
      const home = fs.realpathSync.native(raw);
      if (trustedRoot && path.relative(trustedRoot, home)) return;
      const files = ['java', 'javac'].map(name => path.join(home, bin(name)));
      if (!files.every(file => !path.relative(file, fs.realpathSync.native(file)) && fs.statSync(file).isFile())) return;
      const key = win ? home.toLowerCase() : home;
      if (!found.has(key) || trustedRoot) found.set(key, { home, java: files[0], javac: files[1], trusted: !!trustedRoot });
    } catch { /* Missing or inaccessible installation. */ }
  }
  add(process.env.JAVA_HOME);
  if (win) for (const version of [21, 17, 25, 11]) add(process.env['JAVA_HOME_' + version + '_X64']);
  const base = process.env.ProgramW6432 || process.env.ProgramFiles || 'C:/Program Files';
  const roots = win ? ['Eclipse Adoptium', 'Java', 'Microsoft', 'Amazon Corretto', 'Zulu', 'BellSoft'].map(dir => path.join(base, dir)) : ['/usr/lib/jvm'];
  for (const dir of roots) {
    try {
      if (path.relative(dir, fs.realpathSync.native(dir))) continue;
      const dirs = fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory() && /^(?:jdk|java-|zulu|bellsoft)/i.test(d.name));
      for (const d of dirs.sort((a,b) => b.name.localeCompare(a.name, 'en', { numeric: true })).slice(0, 16)) {
        const home = path.join(dir, d.name);
        add(home, home);
      }
    } catch { /* Optional vendor. */ }
  }
  if (win) {
    const jbr = path.join(base, 'Android/Android Studio/jbr');
    add(jbr, jbr);
  }
  return [...found.values()];
}
module.exports = { jdks };
