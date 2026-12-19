import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { compareBaseline } from '../../scripts/structure.mjs';
import { selectTests } from '../../scripts/run-tests.mjs';

test('조건부 공개 exports를 해석하면서 미해결 import 검사를 유지한다', () => {
  const result = spawnSync(process.execPath, [
    'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs', 'packages/core/src/tools/mcp.ts',
    '--config', 'dependency-cruiser.config.cjs', '--exclude', '^$', '--output-type', 'json',
  ], { encoding: 'utf8', timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr);
  const graph = JSON.parse(result.stdout);
  const mcp = graph.modules.find((item) => item.source === 'packages/core/src/tools/mcp.ts');
  const sdk = mcp.dependencies.filter((item) => item.module.startsWith('@modelcontextprotocol/sdk/'));
  assert.equal(sdk.length, 2);
  assert.ok(sdk.every((item) => !item.couldNotResolve && item.resolved.includes('node_modules/@modelcontextprotocol/sdk/')));
  assert.equal(graph.summary.violations.length, 0);
});

test('기준선은 감소를 허용하고 증가·누락·알 수 없는 규칙은 거절한다', () => {
  assert.deepEqual(compareBaseline({ a: 0 }, { a: 1 }), []);
  assert.equal(compareBaseline({ a: 2 }, { a: 1 }).length, 1);
  assert.equal(compareBaseline({ a: 0 }, {}).length, 1);
  assert.equal(compareBaseline({ newRule: 1 }, { a: 1 }).length, 1);
});

test('변경 시험 선택은 전이 의존·삭제·명시한 비import 자료를 따라간다', () => {
  const files = ['tests/a.test.mjs', 'tests/b.test.mjs'];
  const graph = [
    { source: files[0], dependencies: [{ resolved: 'src/a.ts' }] },
    { source: 'src/a.ts', dependencies: [{ resolved: 'src/shared.ts' }] },
  ];
  assert.deepEqual(selectTests(files, ['src/shared.ts'], graph), [files[0]]);
  assert.deepEqual(selectTests(files, ['tests/b.test.mjs'], graph), [files[1]]);
  assert.deepEqual(selectTests(files, ['fixtures/test.json'], graph, { [files[1]]: ['fixtures/**'] }), [files[1]]);
  assert.deepEqual(selectTests(files, ['README.md'], graph), []);
  assert.deepEqual(selectTests(files, ['package-lock.json'], graph), files);
  const deleted = [{ source: files[0], dependencies: [{ module: '../src/deleted.js', resolved: '../src/deleted.js', couldNotResolve: true }] }];
  assert.deepEqual(selectTests(files, ['src/deleted.ts'], deleted), [files[0]]);
});

test('비교 커밋이 없거나 잘못되면 변경 시험 명령은 실패한다', () => {
  for (const base of ['', 'not-a-real-commit']) {
    const result = spawnSync(process.execPath, ['scripts/run-tests.mjs', '--changed'], {
      encoding: 'utf8', env: { ...process.env, GOVERNANCE_TEST_BASE: base }, timeout: 5000,
    });
    assert.equal(result.status, 1);
  }
});

test('코어 빌드 설정만 바뀌어도 계약 시험을 선택한다', () => {
  const extra = JSON.parse(readFileSync('scripts/test-dependencies.json', 'utf8'));
  const files = ['tests/c0/contracts.test.mjs', 'tests/c0/boundaries.test.mjs'];
  assert.deepEqual(selectTests(files, ['packages/core/tsconfig.json'], [], extra), [files[0]]);
  assert.deepEqual(selectTests(files, ['packages/core/tsconfig.build.json'], [], extra), [files[0]]);
  assert.deepEqual(selectTests(files, ['packages/core/package.json'], [], extra), [files[0]]);
  assert.deepEqual(selectTests(files, ['apps/other/tsconfig.json'], [], extra), []);
});

test('컴파일 결과를 읽는 C6 시험은 원본 인증·도구 변경에 연결된다', () => {
  const extra = JSON.parse(readFileSync('scripts/test-dependencies.json', 'utf8'));
  const files = ['tests/c6/oauth.test.mjs', 'tests/c6/registry.test.mjs', 'tests/c6/mcp.test.mjs'];
  assert.deepEqual(selectTests(files, ['packages/core/src/auth/oauth.ts'], [], extra), [files[0], files[2]]);
  assert.deepEqual(selectTests(files, ['packages/core/src/tools/registry.ts'], [], extra), [files[1], files[2]]);
  assert.deepEqual(selectTests(files, ['packages/core/src/tools/mcp.ts'], [], extra), [files[2]]);
});

test('변경 명령은 코어 tsconfig 단독 변경의 빌드와 시험을 실행하고 잘못된 설정을 거절한다', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'companion-config-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function write(file, content) {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  for (const file of ['dependency-cruiser.config.cjs', 'scripts/test-dependencies.json']) write(file, readFileSync(file, 'utf8'));
  write('package.json', JSON.stringify({ private: true, type: 'module', workspaces: ['packages/*', 'apps/*'] }));
  write('tsconfig.json', JSON.stringify({ compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' } }));
  write('packages/core/package.json', JSON.stringify({ name: '@companion/core', type: 'module' }));
  write('apps/sample/package.json', JSON.stringify({ name: '@companion/sample', type: 'module' }));
  write('packages/core/src/index.ts', 'export const value = 1;');
  write('packages/core/tsconfig.json', JSON.stringify({ compilerOptions: { outDir: 'dist' }, include: ['src/**/*.ts'] }));
  write('tests/c0/contracts.test.mjs', "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { existsSync } from 'node:fs'; test('합성 선언 파일 확인', () => assert.ok(existsSync('packages/core/dist/index.d.ts')));");
  const git = (args) => {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git(['init', '--quiet']);
  git(['add', '--', 'package.json', 'tsconfig.json', 'packages', 'apps', 'scripts', 'tests', 'dependency-cruiser.config.cjs']);
  git(['-c', 'user.name=시험', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', '합성 시험 기준']);
  const base = git(['rev-parse', 'HEAD']);
  const environment = { ...process.env, GOVERNANCE_TEST_BASE: base };
  delete environment.NODE_TEST_CONTEXT;
  const execute = () => spawnSync(process.execPath, [resolve('scripts/run-tests.mjs'), '--changed'], {
    cwd: root, encoding: 'utf8', timeout: 30_000, env: environment,
  });
  write('packages/core/tsconfig.json', JSON.stringify({ compilerOptions: { outDir: 'dist', declaration: true }, include: ['src/**/*.ts'] }));
  assert.equal(git(['diff', '--name-only']), 'packages/core/tsconfig.json');
  const valid = execute();
  assert.equal(valid.status, 0, valid.stdout + valid.stderr);
  assert.match(valid.stdout, /변경 관련 시험: 1개 파일/);
  assert.match(valid.stdout, /합성 선언 파일 확인/);
  write('packages/core/tsconfig.json', JSON.stringify({ compilerOptions: { types: ['missing-synthetic-types'] }, include: ['src/**/*.ts'] }));
  const invalid = execute();
  assert.equal(invalid.status, 1, invalid.stdout + invalid.stderr);
  assert.match(invalid.stdout, /TS2688/);
});

test('실제 세 도구는 빌드 없이 내부 export 사용을 추적하고 구조 위반 증가를 차단한다', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'companion-gates-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function write(file, content) {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  for (const file of ['dependency-cruiser.config.cjs', 'eslint.config.mjs', 'knip.json', 'scripts/structure-baseline.json']) {
    write(file, readFileSync(file, 'utf8'));
  }
  write('eslint.config.mjs', `export { default } from ${JSON.stringify(pathToFileURL(resolve('eslint.config.mjs')).href)};`);
  write('package.json', JSON.stringify({ private: true, type: 'module', workspaces: ['packages/*', 'apps/*'] }));
  write('tsconfig.json', JSON.stringify({ compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' } }));
  write('packages/core/package.json', JSON.stringify({ name: '@companion/core', type: 'module', exports: { '.': './src/index.ts' } }));
  write('apps/sample/package.json', JSON.stringify({ name: '@companion/sample', type: 'module' }));
  write('scripts/run-tests.mjs', 'export {};');
  write('tests/sample.test.mjs', 'export {};');
  write('tests/electron/secrets.test.mjs', "import { readFixture } from '../../packages/core/dist/electron/secrets.js'; readFixture();");
  write('packages/core/src/electron/secrets.ts', 'export const readFixture = () => 1; export const readPublic = () => readFixture();');
  write('packages/core/src/index.ts', "export const value = 1; export { readPublic } from './electron/secrets.js';");
  const execute = () => spawnSync(process.execPath, [resolve('scripts/structure.mjs')], {
    cwd: root, encoding: 'utf8', timeout: 60_000,
  });
  const clean = execute();
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  const complex = (name) => `export function ${name}(x) { if(x) { if(x.a) { if(x.b) { if(x.c) { if(x.d) { if(x.e) { return 1; } } } } } } return 0; }`;
  write('packages/core/src/index.ts', `import '../../../apps/sample/src/main.js'; export { used } from './internal.js'; ${complex('first')} ${complex('second')}`);
  write('apps/sample/src/main.ts', "import '../../../packages/core/src/index.js'; import '../../../packages/core/src/internal.js'; import './missing.js';");
  write('packages/core/src/internal.ts', 'export const used = 1; export const abandoned = 2; export interface Forgotten { n: number }');
  write('packages/core/src/orphan.ts', 'export const orphan = 3;');
  write('packages/core/src/electron/secrets.ts', 'export const readFixture = () => 1; export const unusedFixture = 2;');
  const dirty = execute();
  assert.equal(dirty.status, 1, dirty.stdout + dirty.stderr);
  const counts = JSON.parse(dirty.stdout.slice(dirty.stdout.indexOf('{'), dirty.stdout.lastIndexOf('}') + 1));
  for (const rule of ['dependency-cruiser/no-cycles', 'dependency-cruiser/core-no-apps',
    'dependency-cruiser/apps-public-core-only', 'dependency-cruiser/apps-no-core-internals',
    'dependency-cruiser/no-unresolved', 'knip/files', 'knip/exports', 'knip/types']) {
    assert.ok(counts[rule] > 0, `${rule}: ${dirty.stdout} ${dirty.stderr}`);
  }
  assert.ok(counts['sonarjs/cognitive-complexity'] > 1);
  assert.match(dirty.stdout + dirty.stderr, /knip\/exports: .*secrets\.ts unusedFixture/);
  assert.doesNotMatch(dirty.stdout + dirty.stderr, /knip\/exports: .*secrets\.ts readFixture/);
});
