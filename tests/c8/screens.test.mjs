import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium, expect } from '@playwright/test';

let browser;
let script;
before(async () => {
  script = (await build({ entryPoints: [fileURLToPath(new URL('./screen-fixture.mjs', import.meta.url))], bundle: true, write: false,
    platform: 'browser', format: 'iife' })).outputFiles[0].text;
  browser = await chromium.launch({ headless: true });
});
after(async () => { await browser?.close(); });

async function screen(run, size = { width: 1280, height: 800 }) {
  const page = await browser.newPage({ viewport: size });
  try {
    await page.setContent('<!doctype html><html lang="ko"><meta charset="utf-8"><div id="root"></div></html>');
    await page.addScriptTag({ content: script });
    await run(page);
  } finally { await page.close(); }
}

test('대화: 수신과 기록 병합, 다른 가지 제외, 근거와 HTML 격리', async () => screen(async (page) => {
  await page.evaluate(() => { window.delayHistory = true; fixture.chat(); });
  await expect(page.getByRole('status')).toHaveText('대화를 불러오는 중…');
  await page.evaluate(() => {
    fixture.emit(fixture.message('m1', '실시간 응답'));
    fixture.emit(fixture.message('other', '유출 금지', { scope: { ...fixture.scope, branchId: 'other' } }));
    fixture.resolveHistory([fixture.message('m1', '오래된 응답')]);
  });
  await expect(page.getByText('실시간 응답')).toBeVisible();
  await expect(page.getByText('오래된 응답')).toHaveCount(0);
  await expect(page.getByText('유출 금지')).toHaveCount(0);
  await page.evaluate(() => fixture.emit(fixture.message('m2', '<img src=x onerror="window.injected=true">', {
    evidence: [{ title: '합성 근거', excerpt: '합성 문장', syncedAt: '2026-01-01',
      source: { sourceViewId: '인용 위키', revisionId: '인용 판' } }] })));
  await page.getByText('합성 근거').click();
  await expect(page.getByText('인용 위키', { exact: true })).toBeVisible();
  assert.equal(await page.evaluate(() => window.injected), undefined);
}));

test('대화: 전송 중 중단, 오류 입력 보존, 전환 시 입력 초기화', async () => screen(async (page) => {
  await page.evaluate(() => fixture.chat());
  await page.getByLabel('메시지', { exact: true }).fill('사용자 초안');
  await page.getByRole('button', { name: '보내기', exact: true }).click();
  await page.getByRole('button', { name: '중단', exact: true }).click();
  await page.evaluate(() => fixture.rejectSend());
  await expect(page.getByRole('alert')).toContainText('전송하지 못했습니다');
  await expect(page.getByLabel('메시지', { exact: true })).toHaveValue('사용자 초안');
  assert.deepEqual(await page.evaluate(() => fixture.calls.map((call) => call[0])), ['send', 'interrupt']);
  await page.evaluate(() => fixture.chat({ ...fixture.scope, branchId: 'play' }));
  await expect(page.getByLabel('메시지', { exact: true })).toHaveValue('');
  await page.evaluate(() => fixture.emit(fixture.message('old', '다른 가지')));
  await expect(page.getByText('다른 가지')).toHaveCount(0);
}));

test('대화: 동일 범위 객체 재생성은 재구독하거나 최신 응답을 지우지 않는다', async () => screen(async (page) => {
  await page.evaluate(() => fixture.chat());
  await expect(page.getByText('아직 대화가 없습니다.')).toBeVisible();
  await page.evaluate(() => fixture.emit(fixture.message('latest', '보존할 최신 응답')));
  await expect(page.getByText('보존할 최신 응답')).toBeVisible();
  await page.getByLabel('메시지', { exact: true }).fill('보존할 입력');
  await page.evaluate(() => fixture.chat({ ...fixture.scope, source: { ...fixture.scope.source } }, true));
  await expect(page.getByText('응답을 받는 중…')).toBeVisible();
  await expect(page.getByText('보존할 최신 응답')).toHaveCount(1);
  await expect(page.getByLabel('메시지', { exact: true })).toHaveValue('보존할 입력');
  assert.deepEqual(await page.evaluate(() => fixture.subscriptions), { started: 1, stopped: 0, history: 1 });
  await page.evaluate(() => fixture.chat({ ...fixture.scope, source: { ...fixture.scope.source } }, true, true));
  await expect.poll(() => page.evaluate(() => fixture.subscriptions.history)).toBe(2);
  await expect(page.getByText('대화를 불러오는 중…')).toHaveCount(0);
  await expect(page.getByText('보존할 최신 응답')).toHaveCount(1);
  assert.deepEqual(await page.evaluate(() => fixture.subscriptions), { started: 2, stopped: 1, history: 2 });
}));

test('대화: 조회 재시도도 이전 구독의 최신 응답을 과거 기록으로 덮지 않는다', async () => screen(async (page) => {
  await page.evaluate(() => { window.failHistory = true; fixture.chat(); });
  await expect(page.getByRole('alert')).toContainText('대화를 불러오지 못했습니다');
  await page.evaluate(() => {
    fixture.emit(fixture.message('latest', '재시도 전 최신 응답'));
    window.failHistory = false;
    window.delayHistory = true;
  });
  await expect(page.getByText('재시도 전 최신 응답')).toBeVisible();
  await page.getByRole('button', { name: '다시 불러오기' }).click();
  await expect(page.getByText('대화를 불러오는 중…')).toBeVisible();
  await page.evaluate(() => fixture.resolveHistory([fixture.message('latest', '과거 응답')]));
  await expect(page.getByText('대화를 불러오는 중…')).toHaveCount(0);
  await expect(page.getByText('재시도 전 최신 응답')).toHaveCount(1);
  await expect(page.getByText('과거 응답', { exact: true })).toHaveCount(0);
  assert.deepEqual(await page.evaluate(() => fixture.subscriptions), { started: 2, stopped: 1, history: 2 });
}));

test('기억: 다섯 종류와 세 상태, 정정, 원래 발화, 범위와 빈 상태', async () => screen(async (page) => {
  await page.evaluate(() => {
    const kinds = ['decision', 'open-setting', 'preference', 'question', 'play-assumption'];
    fixture.memory(kinds.map((kind, index) => ({ id: String(index), scope: fixture.scope, kind,
      status: ['confirmed', 'unresolved', 'retracted'][index % 3], text: `합성 기억 ${index}`,
      sourceMessageId: `message-${index}`, replacesId: index === 0 ? '이전 기억' : undefined })));
  });
  await expect(page.getByText('놀이 가정 · 미결')).toBeVisible();
  await expect(page.getByText('정정한 기억: 이전 기억')).toBeVisible();
  await page.getByRole('button', { name: '원래 발화 보기' }).first().click();
  assert.deepEqual(await page.evaluate(() => fixture.calls[0]), ['message', 'message-0']);
  await page.evaluate(() => fixture.memory([{ id: 'x', scope: { ...fixture.scope, modeId: 'other' } }]));
  await expect(page.getByText('저장된 기억이 없습니다.')).toBeVisible();
}));

test('대화: 미선택, 조회 오류와 재시도, 전송 후 응답 중단', async () => screen(async (page) => {
  await page.evaluate(() => fixture.chat(null));
  await expect(page.getByRole('button', { name: '보내기', exact: true })).toBeDisabled();
  await expect(page.getByText('세계관과 대화를 선택하세요.')).toBeVisible();
  await page.evaluate(() => { window.failHistory = true; fixture.chat(); });
  await expect(page.getByRole('alert')).toContainText('대화를 불러오지 못했습니다');
  await page.evaluate(() => { window.failHistory = false; });
  await page.getByRole('button', { name: '다시 불러오기' }).click();
  await expect(page.getByText('아직 대화가 없습니다.')).toBeVisible();
  await page.evaluate(() => fixture.chat(fixture.scope, true));
  await page.getByRole('button', { name: '중단', exact: true }).click();
  assert.equal(await page.evaluate(() => fixture.calls[0][0]), 'interrupt');
}));

for (const status of ['applied', 'conflict', 'forbidden', 'unknown']) {
  test(`비교: ${status}, 중복 승인 방지와 표시 변경안 일치`, async () => screen(async (page) => {
    await page.evaluate(() => fixture.compare());
    await page.getByRole('button', { name: '승인하고 등록' }).dblclick();
    const expected = await page.evaluate(() => fixture.comparison);
    assert.deepEqual(await page.evaluate(() => fixture.calls), [['approve', expected]]);
    await page.evaluate((value) => fixture.resolveApproval({ status: value, revisionId: 'r2', canonResult: '정사 채택 대기' }), status);
    await expect(page.getByRole('status')).toBeVisible();
    await expect(page.getByRole('button', { name: '승인하고 등록' })).toBeDisabled();
    if (status === 'applied') await expect(page.getByRole('status')).toContainText('판: r2. 정사 채택 대기');
    assert.equal(await page.evaluate(() => window.injected), undefined);
  }));
}

for (const width of [1280, 375]) {
  test(`비교: ${width}px 키보드, 원문과 버튼 접근 및 화면 증거`, async () => screen(async (page) => {
    await page.evaluate(() => fixture.compare());
    await expect(page.getByRole('region', { name: '변경 후', exact: true })).toContainText('새 설정');
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: '승인하고 등록' })).toBeFocused();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => fixture.calls[0][0]), 'revise');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const directory = process.env.COMPANION_EVIDENCE_DIR ?? join(tmpdir(), 'companion-c8-evidence');
    await mkdir(directory, { recursive: true });
    await page.screenshot({ path: join(directory, `comparison-${width}.png`), fullPage: true });
    await page.getByRole('button', { name: '거절', exact: true }).click();
    assert.equal(await page.evaluate(() => fixture.calls[1][0]), 'discard');
    await page.evaluate(() => fixture.chat());
    await expect(page.getByText('아직 대화가 없습니다.')).toBeVisible();
    await page.screenshot({ path: join(directory, `conversation-${width}.png`), fullPage: true });
    await page.evaluate(() => fixture.memory([{ id: 'memory', scope: fixture.scope, kind: 'decision',
      status: 'confirmed', text: '이것은 화면 확인용 합성 기억입니다.', sourceMessageId: 'message' }]));
    await expect(page.getByText('이것은 화면 확인용 합성 기억입니다.')).toBeVisible();
    await page.screenshot({ path: join(directory, `memory-${width}.png`), fullPage: true });
  }, { width, height: width === 375 ? 812 : 800 }));
}
