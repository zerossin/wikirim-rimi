import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { before } from 'node:test';
import { acquire } from '../../scripts/codex/acquire.mjs';
import { hostTarget, lock, repoRoot } from '../../scripts/codex/common.mjs';
import { verifyRuntime } from '../../scripts/codex/verify.mjs';

// 계정 없이 공개 런타임을 시험 fixture로 준비한다. 취득 실패를 건너뛰지 않는다.
before(() => acquire({ target: hostTarget }), { timeout: 240_000 });

test('공개 네이티브 런타임: 초기화·동적 도구·중단·재시작 후 재개', { timeout: 60_000 }, async () => {
  const report = await verifyRuntime(join(repoRoot, 'out/codex', hostTarget));
  assert.equal(report.target, hostTarget);
  assert.equal(report.checks.length, 6);
  assert.equal(report.syntheticInferenceRequests, 5);
  assert.deepEqual(report.exposedTools, ['lookup_fixture', 'request_user_input']);
});

test('유효한 기존 캐시여도 요청한 OS·CPU와 다르면 취득을 거절한다', async () => {
  const cache = join(repoRoot, 'out/codex', hostTarget);
  for (const target of Object.keys(lock.targets).filter(target => target !== hostTarget)) {
    await assert.rejects(acquire({ target, out: cache }), /요청한 취득 대상과 캐시 대상 불일치/);
  }
});
