import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

function fixture(t) {
  const parent = resolve('out');
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'gate-setup-'));
  const cleanup = async () => {
    assert.equal(dirname(root), parent);
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  };
  t.after(cleanup);
  const write = (path, value) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), value); };
  for (const name of ['structure.mjs', 'run-tests.mjs', 'workspace-hooks.mjs', 'ensure-dependencies.mjs']) {
    const path = `scripts/${name}`;
    if (existsSync(path)) write(path, readFileSync(path));
  }
  write('scripts/structure-baseline.json', readFileSync('scripts/structure-baseline.json'));
  const tools = {
    'dependency-cruiser': ['bin/dependency-cruiser.mjs', { summary: { violations: [] } }],
    knip: ['bin/knip.js', { issues: [] }], eslint: ['bin/eslint.js', []],
    typescript: ['bin/tsc', null],
  };
  const devDependencies = {};
  const packages = {};
  for (const [name, [bin, output]] of Object.entries(tools)) {
    const path = `fixtures/${name}`;
    devDependencies[name] = `file:${path}`;
    packages[path] = { name, version: '1.0.0', dev: true };
    packages[`node_modules/${name}`] = { resolved: path, link: true };
    write(`${path}/package.json`, JSON.stringify({ name, version: '1.0.0', type: 'module' }));
    const command = output === null ? "writeFileSync('build-done', 'ok');" : `console.log(${JSON.stringify(JSON.stringify(output))});`;
    write(`${path}/${bin}`, `import { appendFileSync, writeFileSync } from 'node:fs'; appendFileSync('tool-calls', ${JSON.stringify(name + '\n')}); ${command}`);
  }
  const pkg = { name: 'synthetic-gate-setup', version: '1.0.0', private: true, type: 'module', devDependencies };
  packages[''] = { name: pkg.name, version: pkg.version, devDependencies };
  write('package.json', JSON.stringify(pkg));
  write('package-lock.json', JSON.stringify({ name: pkg.name, version: pkg.version, lockfileVersion: 3, packages }));
  write('tests/build.test.mjs', "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { existsSync } from 'node:fs'; test('합성 빌드 결과 확인', () => assert.ok(existsSync('build-done')));");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const execute = name => spawnSync(process.execPath, [`scripts/${name}.mjs`], { cwd: root, env, encoding: 'utf8', timeout: 30_000 });
  return { root, write, execute, cleanup };
}

async function holdDirectory(root) {
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    "process.on('message', () => process.exit(0)); process.send('ready');"],
  { cwd: root, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
  const closed = new Promise(resolve => child.once('close', resolve));
  await once(child, 'message');
  return { closed, release: () => { if (child.connected) child.send('release'); } };
}

test('Windows의 짧은 임시 폴더 잠금은 해제를 기다려 정리한다', { skip: process.platform !== 'win32' }, async t => {
  const { root, cleanup } = fixture(t);
  const lock = await holdDirectory(root);
  const timer = setTimeout(lock.release, 150);
  try {
    await cleanup();
    assert.equal(existsSync(root), false);
  } finally { clearTimeout(timer); lock.release(); await lock.closed; }
});

test('Windows의 지속되는 임시 폴더 잠금은 정리 실패로 전달한다', { skip: process.platform !== 'win32' }, async t => {
  const { cleanup, root } = fixture(t);
  const lock = await holdDirectory(root);
  try { await assert.rejects(async () => cleanup(), { code: 'EBUSY' }); }
  finally { lock.release(); await lock.closed; }
});

for (const entry of ['structure', 'run-tests']) {
  test(`의존성 없는 검증 폴더에서 ${entry}가 잠긴 도구를 설치하고 실제 명령을 실행한다`, t => {
    const { root, write, execute } = fixture(t);
    assert.equal(existsSync(join(root, 'node_modules')), false);
    const first = execute(entry);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.ok(existsSync(join(root, 'node_modules/.package-lock.json')));
    const calls = readFileSync(join(root, 'tool-calls'), 'utf8').trim().split('\n');
    assert.deepEqual(calls, entry === 'structure' ? ['dependency-cruiser', 'knip', 'eslint'] : ['typescript']);
    if (entry === 'run-tests') assert.match(first.stdout, /# pass 1/);
    write('node_modules/keep-installed', 'ok');
    const second = execute(entry);
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.equal(readFileSync(join(root, 'node_modules/keep-installed'), 'utf8'), 'ok');
  });
}

test('잠금 파일이 맞지 않아 설치가 실패하면 검사를 통과시키지 않는다', t => {
  const { root, write, execute } = fixture(t);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  pkg.devDependencies['missing-synthetic'] = 'file:fixtures/missing';
  write('package.json', JSON.stringify(pkg));
  const result = execute('structure');
  assert.equal(result.status, 1);
  assert.equal(existsSync(join(root, 'tool-calls')), false);
});

test('불완전한 공유 의존성은 원본을 보존하고 검증 폴더에 독립 설치한다', t => {
  const { root, write, execute } = fixture(t);
  write('fixtures/shared-modules/keep-source', 'ok');
  symlinkSync(join(root, 'fixtures/shared-modules'), join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = execute('structure');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(lstatSync(join(root, 'node_modules')).isSymbolicLink(), false);
  assert.equal(readFileSync(join(root, 'fixtures/shared-modules/keep-source'), 'utf8'), 'ok');
});

test('설치가 제한 시간을 넘기면 설치기 하위 프로세스까지 끝낸 뒤 실패한다', async t => {
  const { root, write } = fixture(t);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  pkg.scripts = { preinstall: 'node hold.mjs' };
  write('package.json', JSON.stringify(pkg));
  write('hold.mjs', "import { writeFileSync } from 'node:fs'; writeFileSync('hold-pid', String(process.pid)); setInterval(() => {}, 1000);");
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const { ensureDependencies } = await import(pathToFileURL(join(root, 'scripts/ensure-dependencies.mjs')).href);
  let pid;
  try {
    await assert.rejects(async () => ensureDependencies(root, Date.now() + 8_000), /시간 초과/);
    pid = Number(readFileSync(join(root, 'hold-pid'), 'utf8'));
    assert.equal(alive(pid), false, `설치기 하위 프로세스 ${pid}가 남음`);
  } finally {
    if (pid && alive(pid)) process.kill(pid);
  }
});
