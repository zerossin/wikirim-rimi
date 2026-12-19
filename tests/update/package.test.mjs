import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, cp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPackage } from '@electron/asar';
import { inspectPackage } from '../../scripts/packaging/package.mjs';
import { verifyReport, windowsInstalled } from '../../scripts/packaging/verify.mjs';
import { verifyArtifacts } from '../../scripts/packaging/common/artifacts.mjs';
import { loadConfig, validateConfig, validateFeed } from '../../scripts/packaging/common/config.mjs';
import { builderConfig } from '../../scripts/packaging/common/electron.mjs';
import { dropSecrets, plan, publish } from '../../scripts/packaging/common/contract.mjs';
import { createHash } from 'node:crypto';

test('배포 feed는 인증 없는 HTTPS, 시험은 loopback HTTP만 허용한다', () => {
  assert.equal(validateFeed(null), null);
  assert.equal(validateFeed('https://updates.example/wikirim'), 'https://updates.example/wikirim/');
  assert.equal(validateFeed('http://127.0.0.1:18765/win/', true), 'http://127.0.0.1:18765/win/');
  for (const url of ['http://example.com', 'https://token@example.com', 'https://example.com/?token=private', 'file:///tmp']) assert.throws(() => validateFeed(url, true));
  assert.throws(() => validateFeed('http://127.0.0.1'));
});

test('설치 증거의 커밋·지문·버전 불일치와 산출물 변조를 거부한다', async t => {
  const root = await mkdtemp(join(tmpdir(), 'companion-build-evidence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'artifacts'));
  await writeFile(join(root, 'artifacts', 'fixture.exe'), '합성');
  const bytes = Buffer.from('합성');
  const manifest = { source: 'a'.repeat(40), sourceFingerprint: 'b'.repeat(64), dirty: false,
    version: '0.4.1', runtimeVersion: '0.164.0', artifacts: [{ name: 'fixture.exe', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }] };
  const report = { ...manifest, packaged: true };
  verifyReport(report, manifest);
  for (const field of ['source', 'sourceFingerprint', 'version']) assert.throws(() => verifyReport({ ...report, [field]: 'wrong' }, manifest));
  await verifyArtifacts(root, manifest);
  await assert.rejects(verifyArtifacts(root, { ...manifest, dirty: true }));
  await writeFile(join(root, 'artifacts', 'fixture.exe'), '변조');
  await assert.rejects(verifyArtifacts(root, manifest), /해시/);
});

test('ASAR에 섞인 환경 파일·변조·실행 파일 누락을 차단한다', async t => {
  const root = await mkdtemp(join(tmpdir(), 'companion-package-integrity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stage = join(root, 'stage');
  await mkdir(stage);
  await writeFile(join(stage, 'package.json'), JSON.stringify({ name: 'synthetic', version: '0.1.0' }, null, 2));
  await writeFile(join(stage, 'main.js'), 'console.log("합성 시험");');
  for (const attack of ['extra', 'changed', 'missing']) {
    const source = join(root, attack);
    const resources = join(root, `${attack}-resources`);
    await cp(stage, source, { recursive: true });
    await mkdir(resources);
    if (attack === 'extra') await writeFile(join(source, '.env'), 'SYNTHETIC_SECRET=fixture');
    if (attack === 'changed') await writeFile(join(source, 'main.js'), 'console.log("변조");');
    if (attack === 'missing') await rm(join(source, 'main.js'));
    await createPackage(source, join(resources, 'app.asar'));
    await assert.rejects(inspectPackage({ resources, stage, runtime: '/unused' }), /허용하지 않은 ASAR 파일|ASAR 파일 변경|ASAR 파일 누락/);
  }
});

test('로컬 OS별 산출물과 격리된 입력 목록, 게시 비활성을 고정한다', async () => {
  const project = await loadConfig('release.config.json');
  const config = builderConfig(project, { app: { appId: 'synthetic', productName: '합성', executableName: 'synthetic' },
    stage: '/stage', output: '/output', version: '0.1.0', arch: 'x64', feed: null });
  assert.equal(config.artifactName, 'companion-wikirim-${version}-${os}-${arch}.${ext}');
  assert.equal(config.electronVersion, '45.0.0');
  assert.equal(config.win.signAndEditExecutable, true);
  assert.equal(config.publish, null);
  assert.equal(config.npmRebuild, true);
  assert.equal(await config.beforeBuild(), false);
  assert.deepEqual(config.win.target, [{ target: 'nsis', arch: ['x64'] }]);
  assert.deepEqual(config.linux.target, [{ target: 'AppImage', arch: ['x64'] }]);
  assert.deepEqual(config.mac.target.map(item => item.target), ['dmg', 'zip']);
  assert.equal(config.nsis.deleteAppDataOnUninstall, false);
  assert.equal(config.nsis.perMachine, false);
  assert.ok(!config.files.includes('**/*'));
  assert.deepEqual(config.files.at(-1), { from: join('/stage', 'node_modules'), to: 'node_modules', filter: ['**/*'] });
  assert.deepEqual(config.extraResources, []);
  assert.equal(config.nsis.oneClick, false);
  assert.equal(config.nsis.runAfterFinish, true);
});

const secret = 'GH_TOKEN';

async function releaseFixture(t, { targets, ...manifestExtra } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'companion-publish-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = { root, config: { ...(await loadConfig('release.config.json')), targets: targets ?? { linux: ['x64'] } } };
  const bytes = Buffer.from('합성 산출물');
  const dirs = [];
  for (const target of Object.entries(project.config.targets).flatMap(([os, archs]) => archs.map(arch => `${os}-${arch}`))) {
    const base = join(root, target);
    await mkdir(join(base, 'artifacts'), { recursive: true });
    await writeFile(join(base, 'artifacts', 'a.AppImage'), bytes);
    await writeFile(join(base, 'manifest.json'), JSON.stringify({ version: '1.2.3', target, source: 'a'.repeat(40), sourceFingerprint: 'b'.repeat(64),
      dirty: false, testFeed: false, artifacts: [{ name: 'a.AppImage', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }], ...manifestExtra }));
    dirs.push(base);
  }
  return { project, dirs };
}

test('설정 파일은 모양이 틀리면 빌드 전에 거부한다', async () => {
  const config = await loadConfig('release.config.json');
  assert.equal(validateConfig(config), config);
  for (const broken of [{ ...config, adapter: 'other' }, { ...config, app: { ...config.app, appId: '' } }, { ...config, publish: { provider: 'github-release', secrets: [] } },
    { ...config, electron: { ...config.electron, platforms: {} } }, { ...config, targets: { linux: [] } }]) assert.throws(() => validateConfig(broken), /빌드 설정/);
});

test('plan은 변경 없이 대상·버전·게시 준비 여부만 알린다', async t => {
  const project = { root: process.cwd(), config: await loadConfig('release.config.json') };
  const os = { win32: 'win', linux: 'linux', darwin: 'mac' }[process.platform];
  const log = t.mock.method(console, 'log', () => {});
  const result = await plan(project, { os, version: '9.8.7' }, {});
  assert.equal(log.mock.callCount(), 1);
  assert.equal(result.버전, '9.8.7');
  assert.deepEqual(result.게시, { 필요한비밀값: [secret], 준비됨: false });
  assert.equal((await plan(project, { os, version: '9.8.7' }, { [secret]: 'x' })).게시.준비됨, true);
  await assert.rejects(plan(project, { os, version: '9.8' }, {}), /세 자리 버전/);
  await assert.rejects(plan(project, { os: os === 'win' ? 'linux' : 'win' }, {}), /로컬 실행기/);
});

test('빌드는 게시 비밀값을 환경에서 지운다', async () => {
  const env = { [secret]: 'x', KEEP: '1' };
  dropSecrets(await loadConfig('release.config.json'), env);
  assert.deepEqual(env, { KEEP: '1' });
});

test('publish는 비밀값이 없으면 아무것도 실행하지 않는다', async t => {
  const { project, dirs } = await releaseFixture(t);
  const calls = [];
  await assert.rejects(publish(project, { from: dirs.join(','), repo: 'owner/repo' }, { env: {}, exec: async (...call) => calls.push(call) }), /비밀값/);
  assert.deepEqual(calls, []);
});

test('publish는 같은 커밋·버전의 필수 산출물을 초안으로만 올린다', async t => {
  const { project, dirs } = await releaseFixture(t);
  const calls = [];
  const exec = async (command, args) => { calls.push([command, ...args]); };
  const result = await publish(project, { from: dirs.join(','), repo: 'owner/repo' }, { env: { [secret]: 'x' }, exec });
  assert.equal(result.tag, 'v1.2.3');
  assert.deepEqual(calls[0].slice(0, 4), ['gh', 'release', 'create', 'v1.2.3']);
  assert.ok(calls[0].includes('--draft'));
  assert.deepEqual(calls[1].slice(0, 4), ['gh', 'release', 'upload', 'v1.2.3']);
  assert.ok(!calls.flat().includes('--clobber'));
  assert.equal(calls[1].filter(item => item.endsWith('a.AppImage')).length, 1);
});

test('publish는 시험용·dirty·누락 산출물과 변조를 거부한다', async t => {
  const env = { [secret]: 'x' };
  const attempt = (project, from) => publish(project, { from, repo: 'owner/repo' }, { env, exec: async () => { throw new Error('실행하면 안 됩니다'); } });
  for (const extra of [{ testFeed: true }, { dirty: true }]) {
    const { project, dirs } = await releaseFixture(t, extra);
    await assert.rejects(attempt(project, dirs.join(',')), /시험용|dirty|깨끗한/);
  }
  const both = await releaseFixture(t, { targets: { linux: ['x64'], win32: ['x64'] } });
  await assert.rejects(attempt(both.project, both.dirs[0]), /필수 OS·CPU/);
  await writeFile(join(both.dirs[0], 'artifacts', 'a.AppImage'), '변조');
  await assert.rejects(attempt(both.project, both.dirs.join(',')), /해시/);
});

test('설치 기록 조회는 없는 제품을 설치된 것으로 보지 않는다', { skip: process.platform !== 'win32' }, async () => {
  assert.equal(await windowsInstalled('companion-no-such-product'), false);
});
