import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { selectTests } from '../../scripts/run-tests.mjs';

const files = (await readdir(new URL('./', import.meta.url)))
  .filter(name => name.endsWith('.test.mjs')).map(name => `tests/codex/${name}`).sort();
const extra = JSON.parse(await readFile(new URL('../../scripts/test-dependencies.json', import.meta.url), 'utf8'));

test('런타임 고정 값과 생성 스키마 및 합성 fixture 변경이 C1 시험으로 연결된다', () => {
  const cases = [
    ['scripts/codex/runtime.lock.json', ['acquire', 'native', 'schema']],
    ['packages/core/src/providers/codex/schema/0.164.0.json', ['native', 'schema']],
    ['tests/fixtures/codex/scenario.json', ['native', 'schema']],
    ['scripts/test-dependencies.json', ['selection']],
  ];
  for (const [changed, names] of cases) {
    assert.deepEqual(selectTests(files, [changed], [], extra).sort(),
      names.map(name => `tests/codex/${name}.test.mjs`), changed);
  }
});
