'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAndroidTools, detect, discover, planBuild } = require('../core/tools/android');
const { createWorkspacePermissions } = require('../core/workspace-permissions');
const { containerArgs } = require('../core/tools/isolated-test');

const image = 'sha256:' + 'a'.repeat(64);

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'lokalai-android-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'project');
  fs.mkdirSync(path.join(root, 'app', 'src', 'main'), { recursive: true });
  const fixtures = { 'settings.gradle.kts': 'include(":app")', 'app/build.gradle.kts': 'buildFeatures { compose = true }',
    'app/src/main/AndroidManifest.xml': '<manifest/>' };
  for (const [file, contents] of Object.entries(fixtures)) fs.writeFileSync(path.join(root, file), contents);
  const permissions = path.join(temp, 'permissions.json');
  const manager = createWorkspacePermissions(permissions);
  const id = manager.add(root);
  manager.set(id, { read: true, list: true, terminal: true, create: true });
  return { temp, root, permissions, manager, id, scope: manager.scope(id), files: Object.keys(fixtures) };
}

test('Android discovery identifies a Compose project without launching Gradle or ADB', (t) => {
  const { scope } = fixture(t);
  assert.equal(detect(scope).android, true);
  assert.equal(detect(scope).composeHint, true);
  assert.equal(typeof discover().java, 'boolean');
  assert.match(detect(scope).script, /build.gradle.kts/);
});

test('project policy keeps physical installation and APK export separate from emulator consent', (t) => {
  const { scope, manager, id, permissions, temp } = fixture(t);
  const tools = createAndroidTools({ scope, root: path.join(temp, 'artifacts') });
  const tool = (name) => tools.find((entry) => entry.name === 'android.' + name);
  assert.equal(tool('emulator_start').projectPolicy(), false);
  assert.throws(() => manager.setAndroidPolicy(id, { image: 'mutable:latest', emulator: true,
    physicalInstall: false, exportApk: false }), { code: 'ANDROID_POLICY_IMAGE_INVALID' });
  assert.throws(() => manager.setAndroidPolicy(id, { image: '', emulator: true,
    physicalInstall: false, exportApk: false }), { code: 'ANDROID_POLICY_IMAGE_REQUIRED' });
  manager.setAndroidPolicy(id, { image, emulator: true, physicalInstall: false, exportApk: false });
  assert.equal(createWorkspacePermissions(permissions).scope(id).androidPolicy().emulator, true);
  assert.equal(tool('emulator_start').projectPolicy(), true);
  assert.equal(tool('physical_install').projectPolicy(), false);
  assert.equal(tool('export').projectPolicy(), false);
  assert.equal(tool('physical_install').manualOnly, true);
});

test('Android local policy and Docker emulator saves are independent', (t) => {
  const { scope, manager, id, permissions } = fixture(t);
  const local = { localGradle: false, physicalInstall: true, exportApk: true };
  manager.setAndroidPolicy(id, local, 'local');
  assert.throws(() => manager.setAndroidPolicy(id, { emulator: true, image: '' }, 'docker'),
    { code: 'ANDROID_POLICY_IMAGE_REQUIRED' });
  assert.deepEqual(createWorkspacePermissions(permissions).scope(id).androidPolicy(), local);
  manager.setAndroidPolicy(id, { emulator: true, image }, 'docker');
  assert.deepEqual(scope.androidPolicy(), { ...local, emulator: true, image });
  const denied = createAndroidTools({ scope }).find(({ name }) => name === 'android.local_gradle');
  assert.equal(denied.projectPolicy(), false);
});

test('Gradle recipe fixes tasks and limits resources without sharing host paths or the network', () => {
  const args = containerArgs('fixture', image, undefined, 'android-instrumentation');
  assert.ok(args.includes('--network=none'));
  assert.ok(args.includes('--read-only'));
  assert.ok(args.includes('--pull=never'));
  assert.ok(args.includes('--memory=4g'));
  assert.ok(!args.includes('--mount'));
  assert.match(args.at(-1), /:app:assembleDebugAndroidTest/);
  assert.match(args.at(-1), /--offline/);
});

test('approved isolated build snapshots only selected source and retains the APK by hash', {
  skip: !discover().docker,
}, async (t) => {
  const { scope, manager, id, temp, root, files } = fixture(t);
  const artifactDir = path.join(temp, 'artifacts');
  const bytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x41]);
  const tools = createAndroidTools({ scope, root: artifactDir, probeImage: async () => null, runBuild: async (_executable, _image, source, opts) => {
    assert.equal(opts.recipe, 'android-build');
    assert.deepEqual(JSON.parse(source).map(([name]) => name), files);
    return { exit: 0, stdout: 'LOKALAI_ANDROID_APK:' + bytes.toString('base64') + '\n', stderr: '' };
  } });
  const tool = (name) => tools.find((entry) => entry.name === 'android.' + name);
  const { createRegistry } = require('../core/tools/registry');
  const { createWorkspace } = require('../main/workspace');
  const registry = createRegistry().addMany(tools);
  const wrapped = createWorkspace({ emit() {}, getRegistry: () => registry, getWindow: () => assert.fail('Unexpected modal'),
    policyPath: path.join(temp, 'tool-policy.json') }).turn(1).tools(registry, new AbortController().signal, scope, true, true, true);
  const args = { image, task: 'apk', files };
  assert.equal((await wrapped.call('android.local_gradle', { task: 'apk' })).code, 'APPROVAL_REQUIRED');
  assert.equal((await registry.call('android.local_gradle', { task: 'apk' })).code, 'APPROVAL_REQUIRED');
  assert.equal(tool('gradle').projectPolicy(args), false);
  assert.equal((await wrapped.call('android.gradle', args)).code, 'APPROVAL_REQUIRED');
  for (const name of ['../extra', 'local.properties', 'app/private.jks', 'app/key.p12']) {
    assert.equal(planBuild({ ...args, files: [...files, name] }, scope), null);
  }
  const plan = planBuild(args, scope);
  assert.ok(plan.exact);
  scope.rememberCommand(plan.key, 'always');
  assert.equal(tool('gradle').projectPolicy(args), true);
  const { result } = await wrapped.call('android.gradle', args);
  assert.equal(result.exit, 0);
  assert.match(result.apk, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(result.stdout, /LOKALAI_ANDROID_APK/);
  manager.setAndroidPolicy(id, { image, emulator: false, physicalInstall: false, exportApk: true });
  assert.equal(tool('export').projectPolicy(), true);
  assert.equal((await wrapped.call('android.export', { apk: result.apk, path: 'example.apk' })).code, 'APPROVAL_REQUIRED');
  tool('export').run({ apk: result.apk, path: 'example.apk' });
  assert.deepEqual(fs.readFileSync(path.join(root, 'example.apk')), bytes);
  assert.throws(() => tool('export').run({ apk: result.apk, path: 'example.apk' }));
});

test('Android Gradle wrapper runs in an actual Docker container with a fixture Gradle', {
  skip: !process.env.LOKALAI_ANDROID_TEST_IMAGE,
}, async (t) => {
  const { scope, temp, files } = fixture(t);
  const tool = createAndroidTools({ scope, root: path.join(temp, 'apk') }).find((item) => item.name === 'android.gradle');
  const args = { image: process.env.LOKALAI_ANDROID_TEST_IMAGE, task: 'apk', files };
  const safe = planBuild(args, scope);
  scope.rememberCommand(safe.key, 'always');
  const response = await tool.run(args, {});
  assert.equal(response.exit, 0, JSON.stringify(response));
  assert.match(response.apk, /^[a-f0-9]{64}$/);
  assert.match(response.stdout, /fixture Gradle/);
});

test('readiness explains missing approval, wrong hash and oversized inputs before running Docker', {
  skip: !discover().docker,
}, async (t) => {
  const { scope, root, temp, files } = fixture(t);
  let inspections = 0;
  const { blocker } = require('../core/task-blockers');
  const tool = createAndroidTools({ scope, root: path.join(temp, 'apk'), probeImage: async () => {
    inspections++;
    return blocker('missingImage', 'Локальный образ отсутствует');
  } }).find(({ name }) => name === 'android.readiness');
  const args = { image, task: 'apk', files };
  assert.equal((await tool.run({ ...args, image: image.slice(7) }, {})).blocker.code, 'ANDROID_IMAGE_REQUIRED');
  assert.equal((await tool.run(args, {})).blocker.code, 'APPROVAL_REQUIRED');
  const approved = planBuild(args, scope);
  scope.rememberCommand(approved.key, 'always');
  assert.equal((await tool.run(args, {})).blocker.code, 'DOCKER_IMAGE_MISSING');
  assert.equal(inspections, 1);
  fs.truncateSync(path.join(root, files[0]), 16 * 1024 * 1024 + 1);
  assert.equal((await tool.run(args, {})).blocker.code, 'ANDROID_PROJECT_INPUT');
  assert.equal(inspections, 1);
});

test('Docker readiness distinguishes failed engine, nonexistent image and Linux image without SDK', {
  skip: !process.env.LOKALAI_TEST_DOCKER_IMAGE,
}, async () => {
  const { inspectImage, inspectAndroidImage } = require('../core/tools/isolated-test');
  const { dockerExecutable } = require('../core/tools/safe-terminal');
  assert.equal((await inspectImage(process.execPath, image)).code, 'DOCKER_UNAVAILABLE');
  const docker = dockerExecutable(process.platform);
  assert.equal((await inspectImage(docker, image)).code, 'DOCKER_IMAGE_MISSING');
  const local = process.env.LOKALAI_TEST_DOCKER_IMAGE;
  assert.equal(await inspectImage(docker, local), null);
  const mismatch = await inspectAndroidImage(docker, local);
  assert.equal(mismatch.code, 'DOCKER_IMAGE_INCOMPATIBLE');
  assert.match(mismatch.component, /Android SDK/);
});

test('local verification selects fixed Gradle tasks and rejects trailing commands', () => {
  const { localGradleTask } = require('../core/tools/android');
  assert.equal(localGradleTask('lokalai-android-local apk'), 'apk');
  assert.equal(localGradleTask('lokalai-android-local unit'), 'unit');
  for (const command of ['lokalai-android-local apk & dir', 'lokalai-android-local unit --init-script rogue',
    'lokalai-android-local installRelease', 'gradlew.bat assembleDebug']) assert.equal(localGradleTask(command), null);
});

test('локальный Gradle использует постоянный кэш и запрашивает сеть только в согласованных режимах', async (t) => {
  const { scope } = fixture(t);
  const wrapper = process.platform === 'win32' ? 'gradlew.bat' : 'gradlew';
  fs.mkdirSync(path.join(scope.root, 'gradle/wrapper'), { recursive: true });
  for (const file of [wrapper, 'gradle/wrapper/gradle-wrapper.jar', 'gradle/wrapper/gradle-wrapper.properties']) {
    fs.writeFileSync(path.join(scope.root, file), 'fixture');
  }
  const calls = [];
  const tool = createAndroidTools({ scope, inspectHost: () => ({ java: true, sdk: scope.root }), jobs: {
    async run(_, argv, options) {
      calls.push({ argv, home: options.env.GRADLE_USER_HOME });
      const offline = argv.includes('--offline');
      if (offline) {
        options.onOutput('stderr', 'No cached ');
        options.onOutput('stderr', 'version of dependency available for offline mode.');
      }
      return { jobId: String(calls.length), exit: offline ? 1 : 0, reason: offline ? 'nonzero-exit' : null };
    },
  } }).find(({ name }) => name === 'android.local_gradle');
  await assert.rejects(tool.run({ task: 'apk', mode: 'online' }, {}), { code: 'APPROVAL_REQUIRED' });
  assert.equal(calls.length, 0);
  assert.match(tool.approvalDetail({ task: 'apk' }), /сетевую попытку/);
  const offline = await tool.run({ task: 'apk', mode: 'offline' }, { manualApproved: true });
  assert.equal(offline.category, 'gradle-offline-cache');
  assert.equal(offline.blocker.code, 'GRADLE_DEPENDENCIES');
  assert.equal(calls.length, 1);
  const automatic = await tool.run({ task: 'apk' }, { manualApproved: true });
  assert.equal(automatic.exit, 0);
  assert.equal(automatic.previousJobId, '2');
  assert.equal(calls.length, 3);
  assert.equal(calls[2].argv.includes('--offline'), false);
  assert.ok(calls.every(({ argv, home }) => argv.includes('--console=plain') && path.isAbsolute(home) && home === calls[0].home));
});
