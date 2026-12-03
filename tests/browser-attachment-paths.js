'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { checkedFiles } = require('../core/tools/browser-attachments');
const { createWorkspacePermissions } = require('../core/workspace-permissions');

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lokalai-upload-paths-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'Рабочая директория с длинным именем');
  const sibling = root + ' extra';
  const picture = 'Фотография с длинным именем.png';
  for (const dir of [root, sibling]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, picture), 'image fixture');
  }
  return { temp, root, sibling, picture };
}

test('attachments accept Cyrillic absolute/relative paths and reject escapes and filesystem links', (t) => {
  const { root, sibling, picture } = fixture(t);
  const local = { sandboxRoot: root };
  const absolute = path.join(root, picture);
  assert.equal(checkedFiles([absolute], local)[0].name, picture);
  assert.equal(checkedFiles([picture], local)[0].buffer.toString(), 'image fixture');
  if (process.platform === 'win32') {
    assert.equal(checkedFiles([absolute.toUpperCase()], local)[0].buffer.toString(), 'image fixture');
    assert.throws(() => checkedFiles([picture + ':stream'], local), /Недопустимый путь/);
  }
  assert.throws(() => checkedFiles([path.join(sibling, picture)], local), /вне разрешённых/);
  assert.throws(() => checkedFiles(['../outside.png'], local), /Недопустимый путь/);
  for (const [name, destination] of [['outside', sibling], ['inside', root]]) {
    fs.symlinkSync(destination, path.join(root, name), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => checkedFiles([path.join(name, picture)], local), /ссылки запрещены/);
  }
  const fileLink = path.join(root, 'symlink.png');
  try {
    fs.symlinkSync(absolute, fileLink, 'file');
    assert.throws(() => checkedFiles([fileLink], local), /ссылки запрещены/);
  } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(error.code)) throw error;
    t.diagnostic('Windows disabled creation of file symlinks for this account');
  }
  fs.linkSync(absolute, path.join(root, 'hardlink.png'));
  assert.throws(() => checkedFiles(['hardlink.png'], local), /ссылки запрещены/);
  assert.throws(() => checkedFiles([absolute], local), /ссылки запрещены/);
});

function shortName(location) {
  const command = `
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
using System.Text;
public static class LokalAIPath {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern uint GetShortPathName(string input, StringBuilder output, uint capacity);
}
'@
$output = [System.Text.StringBuilder]::new(32768)
$length = [LokalAIPath]::GetShortPathName($env:LOKALAI_PATH_TEST_INPUT, $output, $output.Capacity)
if ($length -gt 0 -and $length -lt $output.Capacity) { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $output.ToString() }
`;
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    { env: { ...process.env, LOKALAI_PATH_TEST_INPUT: location }, encoding: 'utf8', windowsHide: true }).trim();
}

test('Windows 8.3 aliases stay within canonical roots, including a scoped project', { skip: process.platform !== 'win32' }, (t) => {
  const { temp, root, sibling, picture } = fixture(t);
  const direct = path.join(root, picture);
  const aliases = [root, direct, path.join(sibling, picture)].map(shortName);
  if (!aliases.every(Boolean) || !aliases.slice(0, 2).some((entry) => /[~]\d/.test(path.basename(entry)))) return t.skip('Short names are disabled on this NTFS volume');
  const [shortRoot, shortFile, outside] = aliases;
  for (const sandboxRoot of [root, shortRoot]) {
    assert.equal(checkedFiles([shortFile], { sandboxRoot })[0].name, picture);
    assert.equal(checkedFiles([path.basename(shortFile)], { sandboxRoot })[0].name, picture);
    assert.throws(() => checkedFiles([outside], { sandboxRoot }), /вне разрешённых/);
  }
  const manager = createWorkspacePermissions(path.join(temp, 'permissions.json'));
  const id = manager.add(fs.realpathSync.native(root));
  manager.set(id, { read: true, share: true });
  const scope = manager.scope(id);
  assert.equal(checkedFiles([shortFile], { sandboxRoot: root, scope })[0].name, picture);
  assert.throws(() => checkedFiles([outside], { sandboxRoot: root, scope }), /вне разрешённых/);
});
