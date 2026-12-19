import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { acquire, inspectPackage, licenses, validateEntries, verifyArchive, verifyInstalled } from '../../scripts/codex/acquire.mjs';
import { hostTarget, inside, inventory, isolatedEnv, lock, options, run, systemTar, targetSpec } from '../../scripts/codex/common.mjs';

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'companion-acquire-test-'));
  t.after(async () => { inside(tmpdir(), root); await rm(root, { recursive: true, force: true }); });
  return root;
}

async function fakePackage(root, target = hostTarget) {
  const spec = targetSpec(target);
  const [os, cpu] = target.split('-');
  const suffix = os === 'win32' ? '.exe' : '';
  const base = `package/vendor/${spec.triple}`;
  const native = { layoutVersion: 1, version: lock.version, target: spec.triple, variant: 'codex',
    entrypoint: `bin/codex${suffix}`, resourcesDir: 'codex-resources', pathDir: 'codex-path' };
  const files = { 'package/package.json': JSON.stringify({ name: '@openai/codex', version: `${lock.version}-${target}`, os: [os], cpu: [cpu] }),
    [`${base}/codex-package.json`]: JSON.stringify(native) };
  for (const name of [`bin/codex${suffix}`, `bin/codex-code-mode-host${suffix}`, `codex-path/rg${suffix}`,
    'codex-resources/voice/NOTICE.md', 'codex-resources/voice/sources.json',
    ...(os === 'win32' ? ['codex-resources/codex-command-runner.exe',
      'codex-resources/codex-windows-sandbox-setup.exe', 'codex-resources/voice/windows-crt.json'] : []),
    ...(os === 'linux' ? ['codex-resources/bwrap'] : [])]) files[`${base}/${name}`] = '합성 파일';
  for (const [name, text] of Object.entries(files)) {
    const path = inside(root, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  }
  return { base, native };
}

async function syntheticAcquisition(t) {
  const root = await temporary(t);
  const source = join(root, 'source');
  const { base } = await fakePackage(source);
  await writeFile(join(source, base, 'codex-resources/voice/sources.json'), JSON.stringify({ sources: [] }));
  const archive = join(root, 'fixture.tgz');
  await run(systemTar(), ['-czf', archive, '-C', source, 'package']);
  const files = await inventory(join(source, 'package'));
  const notice = Buffer.from('합성 동봉 고지');
  const noticeHash = createHash('sha256').update(notice).digest('hex');
  const spec = targetSpec(hostTarget);
  const notices = lock.supplementalNotices;
  t.after(() => { lock.targets[hostTarget] = spec; lock.supplementalNotices = notices; });
  lock.supplementalNotices = notices.map(item => ({ ...item, sha256: noticeHash }));
  lock.targets[hostTarget] = { ...spec,
    integrity: `sha512-${createHash('sha512').update(await readFile(archive)).digest('base64')}`,
    fileCount: files.length, unpackedSize: files.reduce((size, file) => size + file.size, 0),
    resources: (spec.resources ?? []).map(item => ({ ...item, notice: { ...item.notice, sha256: noticeHash } })),
  };
  const cache = join(root, 'cache');
  return { archive, cache, out: join(cache, hostTarget), notice };
}

test('네 제품 대상은 버전·무결성·크기와 플랫폼을 고정한다', () => {
  assert.deepEqual(Object.keys(lock.targets).sort(), ['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64']);
  for (const [target, spec] of Object.entries(lock.targets)) {
    assert.equal(spec.url, `https://registry.npmjs.org/@openai/codex/-/codex-${lock.version}-${target}.tgz`);
    assert.match(spec.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
    assert.ok(spec.unpackedSize > 300 * 1024 * 1024);
    assert.ok(spec.fileCount > 40);
  }
  assert.throws(() => targetSpec('win32-arm64'), /지원하지 않는 대상/);
});

test('다운로드 무결성이 틀리면 추출 전에 거절한다', async t => {
  const root = await temporary(t);
  const archive = join(root, 'fixture.tgz');
  const bytes = Buffer.from('실제 바이너리가 아닌 합성 압축 자료');
  await writeFile(archive, bytes);
  const spec = { integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` };
  await verifyArchive(archive, spec);
  await writeFile(archive, Buffer.concat([bytes, Buffer.from('변조')]));
  await assert.rejects(verifyArchive(archive, spec), /SHA-512 불일치/);
});

test('OS 기본 tar로 절대 경로의 압축 파일을 만들고 읽는다', async t => {
  const root = await temporary(t);
  await mkdir(join(root, 'package'));
  await writeFile(join(root, 'package/fixture.txt'), '합성 파일');
  const archive = join(root, 'fixture.tgz');
  await run(systemTar(), ['-czf', archive, '-C', root, 'package']);
  const { stdout } = await run(systemTar(), ['-tzf', archive]);
  assert.ok(stdout.split(/\r?\n/).includes('package/fixture.txt'));
});

test('압축 경로 이탈·링크·중복 경로를 거절한다', () => {
  validateEntries(['package/', 'package/bin/codex'], ['d', '-']);
  for (const name of ['../outside', '/package/bin', 'C:/package/bin', 'package/../outside',
    'package/./bin', 'package\\..\\outside', 'package//bin', 'package/bin\nextra']) {
    assert.throws(() => validateEntries([name], ['-']), /안전하지 않은/);
  }
  for (const kind of ['l', 'h', 'b', 'p']) assert.throws(() => validateEntries(['package/bin'], [kind]), /안전하지 않은/);
  assert.throws(() => validateEntries(['package/A', 'package/a'], ['-', '-']), /안전하지 않은/);
  assert.throws(() => validateEntries(['package/bin'], []), /목록 불일치/);
});

test('패키지 target·버전·보조 자원의 계약을 검사한다', async t => {
  const root = await temporary(t);
  const { base, native } = await fakePackage(root);
  const paths = await inspectPackage(root, hostTarget);
  assert.ok(paths.executable.startsWith(base));
  const manifest = join(root, base, 'codex-package.json');
  await writeFile(manifest, JSON.stringify({ ...native, version: '0.0.0' }));
  await assert.rejects(inspectPackage(root, hostTarget), /manifest 불일치/);
  await writeFile(manifest, JSON.stringify(native));
  const helper = join(root, base, `bin/codex-code-mode-host${hostTarget.startsWith('win32') ? '.exe' : ''}`);
  await rm(helper);
  await assert.rejects(inspectPackage(root, hostTarget), { code: 'ENOENT' });
});

test('취득 후 파일 변조와 대상 오인 실행을 차단한다', async t => {
  const root = await temporary(t);
  const { base } = await fakePackage(root);
  const files = (await inventory(join(root, 'package'))).map(file => ({ ...file, path: `package/${file.path}` }));
  const manifest = { formatVersion: 1, version: lock.version, target: hostTarget,
    integrity: targetSpec(hostTarget).integrity, sourceCommit: lock.sourceCommit, files };
  await writeFile(join(root, 'runtime.json'), JSON.stringify(manifest));
  await assert.rejects(verifyInstalled(root), /공개 패키지 고정 값 불일치/);
  await writeFile(join(root, base, 'codex-resources/voice/NOTICE.md'), '변조');
  await assert.rejects(verifyInstalled(root), /파일 누락·추가 또는 해시 불일치/);
  const other = hostTarget === 'win32-x64' ? 'linux-x64' : 'win32-x64';
  await writeFile(join(root, 'runtime.json'), JSON.stringify({ ...manifest, target: other,
    integrity: targetSpec(other).integrity }));
  await assert.rejects(verifyInstalled(root), /현재 환경에서 실행할 수 없는 대상/);
});

test('기존 불완전 폴더를 덮어쓰거나 다운로드하지 않는다', async t => {
  const root = await temporary(t);
  const marker = join(root, 'keep.txt');
  await writeFile(marker, '기존 파일');
  await assert.rejects(acquire({ target: hostTarget, out: root }), { code: 'ENOENT' });
  assert.equal(await readFile(marker, 'utf8'), '기존 파일');
  await assert.rejects(access(join(root, 'package')), { code: 'ENOENT' });
});

test('같은 빈 폴더의 동시 취득은 먼저 게시된 묶음을 검증하고 모두 성공한다', async t => {
  const input = await syntheticAcquisition(t);
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  let downloads = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++downloads === 2) release();
    await ready;
    return new Response(input.notice);
  });
  const results = await Promise.allSettled([acquire(input), acquire(input)]);
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'fulfilled'],
    results.filter(result => result.status === 'rejected').map(result => result.reason.stack).join('\n'));
  assert.equal((await verifyInstalled(input.out)).target, hostTarget);
  assert.deepEqual(await readdir(input.cache), [hostTarget], '각 취득의 임시 폴더가 남으면 안 됨');
});

test('취득 중 다른 프로세스가 만든 불완전한 목적지는 성공으로 취급하거나 덮어쓰지 않는다', async t => {
  const input = await syntheticAcquisition(t);
  t.mock.method(globalThis, 'fetch', async () => {
    await mkdir(input.out, { recursive: true });
    await writeFile(join(input.out, 'keep.txt'), '경쟁 프로세스의 합성 파일');
    return new Response(input.notice);
  });
  await assert.rejects(acquire(input), error => ['EPERM', 'EEXIST', 'ENOTEMPTY'].includes(error.code));
  assert.equal(await readFile(join(input.out, 'keep.txt'), 'utf8'), '경쟁 프로세스의 합성 파일');
  await assert.rejects(access(join(input.out, 'runtime.json')), { code: 'ENOENT' });
  assert.deepEqual(await readdir(input.cache), [hostTarget]);
});

test('Linux bwrap의 버전·라이선스·고지·실행 파일을 목록에 연결한다', async t => {
  const root = await temporary(t);
  for (const target of Object.keys(lock.targets)) {
    const { base } = await fakePackage(root, target);
    await writeFile(join(root, base, 'codex-resources/voice/sources.json'), JSON.stringify({ sources: [] }));
    const list = await licenses(root, target, base);
    const component = list.components.find(x => x.name === 'bubblewrap');
    if (target === 'linux-x64') {
      assert.ok(component, 'bwrap이 동봉되면 bubblewrap 고지도 목록에 있어야 함');
      assert.equal(component.version, '0.11.2');
      assert.equal(component.license, 'LGPL-2.0-or-later');
      assert.equal(component.path, `${base}/codex-resources/bwrap`);
      assert.deepEqual(component.notices, ['licenses/bubblewrap/COPYING']);
    } else assert.equal(component, undefined);
  }
});

test('사용자 환경의 키·전역 인증 경로를 자식에 전달하지 않는다', () => {
  const env = isolatedEnv('synthetic-home');
  assert.equal(env.CODEX_HOME, 'synthetic-home');
  assert.equal(env.CODEX_SQLITE_HOME, 'synthetic-home');
  for (const key of Object.keys(env)) assert.ok(!/TOKEN|API_KEY|PROXY$/.test(key) || key === 'NO_PROXY');
  assert.equal(env.HOME, env.USERPROFILE);
});

test('인자 오류와 루트 밖 경로를 거절한다', () => {
  assert.deepEqual(options(['--target', 'win32-x64', '--check'], { target: 'value', check: 'flag' }), { target: 'win32-x64', check: true });
  assert.throws(() => options(['--target'], { target: 'value' }), /값이 필요함/);
  assert.throws(() => options(['--other'], {}), /잘못된 인자/);
  assert.throws(() => options(['--check', '--check'], { check: 'flag' }), /잘못된 인자/);
  assert.throws(() => inside(tmpdir(), '../outside'), /폴더 밖/);
});
