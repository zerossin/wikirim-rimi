import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkBoundaries } from '../../scripts/check-boundaries.mjs';

function fixture(t, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'companion-c0-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = {
    'package.json': JSON.stringify({ private: true, type: 'module' }),
    'packages/core/package.json': JSON.stringify({ name: '@companion/core', type: 'module', exports: { '.': './src/index.ts', './electron': './src/electron.ts', './react': './src/react.ts' } }),
    'apps/sample/package.json': JSON.stringify({ name: '@companion/sample', type: 'module' }),
    'packages/core/src/index.ts': 'export interface Sample { id: string }',
    ...extra,
  };
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(root, name, '..'), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return checkBoundaries(root);
}

test('세 공개 진입점과 무관한 문자열은 허용한다', (t) => {
  const result = fixture(t, { 'apps/sample/src/main.ts': `import type { Sample } from '@companion/core'; import '@companion/core/electron'; export * from '@companion/core/react'; const label = '@companion/core/private';` });
  assert.deepEqual(result.errors, []);
});

for (const syntax of [
  "import '@companion/core/src/private.js'",
  "export * from '@companion/core/contracts'",
  "const value = import('@companion/core/private')",
  "const value = require('@companion/core/private')",
  "type Value = import('@companion/core/private').Value",
]) test(`비공개 경로 거절: ${syntax}`, (t) => {
  assert.match(fixture(t, { 'apps/sample/src/main.ts': syntax }).errors.join('\n'), /비공개 import/);
});

test('상대 경로로 코어에 접근해도 거절한다', (t) => {
  assert.match(fixture(t, { 'apps/sample/src/main.ts': "import '../../../packages/core/src/index.js'" }).errors.join('\n'), /공개 진입점/);
});

test('tsconfig paths로 코어에 접근해도 거절한다', (t) => {
  assert.match(fixture(t, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '#private': ['packages/core/src/index.ts'] } } }),
    'apps/sample/src/main.ts': "import '#private'",
  }).errors.join('\n'), /공개 진입점/);
});

test('코어에서 앱을 상대 경로와 패키지 이름으로 참조할 수 없다', (t) => {
  assert.match(fixture(t, {
    'packages/core/src/index.ts': "import '../../../apps/sample/src/main.js'; import '@companion/sample/private'",
    'apps/sample/src/main.ts': 'export {}',
  }).errors.join('\n'), /코어가 앱/);
});

test('실행 import가 없어도 코어의 앱 패키지 의존을 거절한다', (t) => {
  assert.match(fixture(t, { 'apps/sample/package.json': JSON.stringify({ name: '@companion/sample', dependencies: { '@companion/core': '0.0.0' } }),
    'packages/core/package.json': JSON.stringify({ name: '@companion/core', dependencies: { '@companion/sample': '0.0.0' } }),
  }).errors.join('\n'), /코어의 앱 의존/);
});

test('파일 순환 참조를 검출한다', (t) => {
  assert.match(fixture(t, { 'packages/core/src/a.ts': "import './b.js'", 'packages/core/src/b.ts': "import './a.js'" }).errors.join('\n'), /순환 참조/);
});

test('비고정 버전과 계산한 모듈 경로를 거절한다', (t) => {
  const errors = fixture(t, { 'package.json': JSON.stringify({ devDependencies: { typescript: '^5.9.3' } }), 'apps/sample/src/main.ts': 'import(name)' }).errors.join('\n');
  assert.match(errors, /의존 버전을 고정/);
  assert.match(errors, /계산된 모듈 경로/);
});

test('공개 exports를 추가하거나 빠뜨리면 거절한다', (t) => {
  assert.match(fixture(t, { 'packages/core/package.json': JSON.stringify({ name: '@companion/core', exports: { '.': './src/index.ts', './*': './src/*' } }) }).errors.join('\n'), /세 진입점/);
});
