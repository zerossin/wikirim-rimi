import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium, expect } from '@playwright/test';
import { readPrompt, promptReply } from '../../packages/core/dist/providers/codex/prompts.js';

let browser; let script;
before(async () => {
  script = (await build({ entryPoints: [fileURLToPath(new URL('./prompt-fixture.mjs', import.meta.url))], bundle: true, write: false, platform: 'browser', format: 'iife' })).outputFiles[0].text;
  browser = await chromium.launch({ headless: true });
});
after(async () => browser?.close());
for (const width of [1280, 375]) test(`${width}px 승인 카드에서 양식·미등록 요청을 직접 입력하고 거절한다`, async () => {
  const page = await browser.newPage({ viewport: { width, height: 812 } }); const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.setContent('<!doctype html><html lang="ko"><meta charset="utf-8"><div id="root"></div></html>');
    await page.addScriptTag({ content: script });
    await page.evaluate(() => window.showPrompts([
      { id: 'form', kind: 'form', server: '합성 외부 앱', message: '보낼 내용을 확인하세요.', schema: { type: 'object', required: ['name', 'count', 'ok'], properties: {
        name: { type: 'string', title: '이름' }, count: { type: 'integer', title: '개수' }, ok: { type: 'boolean', title: '확인' }, option: { type: 'string', title: '선택', enum: ['첫째', '둘째'] },
      } } },
      { id: 'unknown', kind: 'provider-request', method: 'future/requestApproval', params: { message: '<img src=x onerror="window.injected=true">' } },
    ]));
    assert.deepEqual(await page.evaluate(() => window.answers), []);
    await page.getByLabel('이름 (필수)').fill('합성 사용자'); await page.getByLabel('개수 (필수)').fill('3');
    await page.getByLabel('확인 (필수)').selectOption('false'); await page.getByLabel('선택', { exact: true }).selectOption({ label: '둘째' });
    const form = page.locator('article').first(); await form.getByRole('button', { name: '입력 내용 보내기' }).click();
    await expect.poll(() => page.evaluate(() => window.answers.length)).toBe(1);
    assert.deepEqual((await page.evaluate(() => window.answers))[0], { id: 'form', answer: { response: { name: '합성 사용자', count: 3, ok: false, option: '둘째' } } });
    const unknown = page.locator('article').last(); await unknown.getByLabel('회신 내용 (JSON)').fill('깨진 JSON');
    await unknown.getByRole('button', { name: '입력 내용 보내기' }).click(); await expect(unknown.getByRole('alert')).toHaveText('입력 내용을 확인하세요.');
    await unknown.getByRole('button', { name: '거절', exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.answers.length)).toBe(2);
    assert.deepEqual((await page.evaluate(() => window.answers))[1], { id: 'unknown', answer: { decision: 'deny' } });
    assert.equal(await page.evaluate(() => window.injected), undefined);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)); assert.deepEqual(errors, []);
    if (process.env.COMPANION_EVIDENCE_DIR) {
      await mkdir(process.env.COMPANION_EVIDENCE_DIR, { recursive: true }); await page.screenshot({ path: join(process.env.COMPANION_EVIDENCE_DIR, `approval-forms-${width}.png`), fullPage: true });
    }
  } finally { await page.close(); }
});

for (const width of [1280, 375]) test(`${width}px oneOf 범위·패턴·혼합형을 입력하고 상수형의 숫자를 제공자까지 보존한다`, async () => {
  const page = await browser.newPage({ viewport: { width, height: 812 } });
  const method = 'mcpServer/elicitation/request';
  const schema = { type: 'object', additionalProperties: false, properties: {
    range: { type: 'integer', title: '정수 범위', oneOf: [{ minimum: 0, maximum: 9 }, { minimum: 20, maximum: 29 }] },
    pattern: { type: 'string', title: '문자열 패턴', oneOf: [{ pattern: '^A' }, { pattern: '^B' }] },
    mixed: { type: 'integer', title: '상수와 범위', oneOf: [{ const: 0 }, { minimum: 20, maximum: 29 }] },
    constant: { type: 'integer', title: '상수 선택', oneOf: [{ const: 0 }, { const: 2 }] },
    empty: { type: 'string', title: '빈 문자열과 패턴', oneOf: [{ const: '' }, { minLength: 1, pattern: '^A' }] },
  } };
  schema.required = Object.keys(schema.properties);
  const prompt = readPrompt(method, 'oneof-form', { serverName: '합성 앱', mode: 'openai/form', message: '조건별 입력 시험', requestedSchema: schema }, new Map());
  const pending = { requestId: prompt.id, method, prompt };
  const content = { range: 5, pattern: 'Alpha', mixed: 25, constant: 0, empty: '' };
  assert.deepEqual(promptReply(pending, { response: content }), { action: 'accept', content });
  try {
    await page.exposeFunction('verifyPromptAnswer', (id, answer) => { assert.equal(id, prompt.id); return promptReply(pending, answer); });
    await page.setContent('<!doctype html><html lang="ko"><meta charset="utf-8"><div id="root"></div></html>');
    await page.addScriptTag({ content: script }); await page.evaluate((value) => window.showPrompts([value]), prompt);
    const range = page.getByLabel('정수 범위 (필수)', { exact: true });
    const pattern = page.getByLabel('문자열 패턴 (필수)', { exact: true });
    const mixed = page.getByLabel('상수와 범위 (필수)', { exact: true });
    await range.fill('5'); await pattern.fill('Alpha'); await mixed.fill('25');
    await page.getByLabel('상수 선택 (필수)', { exact: true }).selectOption({ index: 1 });
    const send = page.getByRole('button', { name: '입력 내용 보내기', exact: true });
    await send.click(); await expect.poll(() => page.evaluate(() => window.answers.length)).toBe(1);
    assert.deepEqual(await page.evaluate(() => window.attempts), [{ id: prompt.id, answer: { response: content } }]);
    assert.deepEqual(await page.evaluate(() => window.replies), [{ action: 'accept', content }]);
    // 일반 입력으로 받은 값도 제공자의 조건 검증을 통과해야 한다.
    for (const [field, invalid, valid] of [[range, '10', '5'], [pattern, 'Charlie', 'Alpha'], [mixed, '10', '25']]) {
      await field.fill(invalid); await send.click();
      await expect(page.getByRole('alert')).toHaveText('입력 내용을 확인하세요.');
      assert.equal((await page.evaluate(() => window.answers)).length, 1);
      await field.fill(valid);
    }
    // 혼합형의 상수도 별도 선택 분기 없이 같은 숫자 입력으로 전달한다.
    await mixed.fill('0'); await send.click(); await expect.poll(() => page.evaluate(() => window.answers.length)).toBe(2);
    assert.deepEqual((await page.evaluate(() => window.replies))[1], { action: 'accept', content: { ...content, mixed: 0 } });
    await mixed.fill('25'); await send.click(); await expect.poll(() => page.evaluate(() => window.answers.length)).toBe(3);
    assert.deepEqual((await page.evaluate(() => window.replies))[2], { action: 'accept', content });
    await expect(page.getByRole('alert')).toHaveCount(0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.COMPANION_EVIDENCE_DIR) {
      await mkdir(process.env.COMPANION_EVIDENCE_DIR, { recursive: true }); await page.screenshot({ path: join(process.env.COMPANION_EVIDENCE_DIR, `form-oneof-${width}.png`), fullPage: true });
    }
  } finally { await page.close(); }
});

for (const width of [1280, 375]) test(`${width}px 양식의 enum 타입과 빈 문자열을 실제 제공자 검증까지 보존한다`, async () => {
  const page = await browser.newPage({ viewport: { width, height: 812 } });
  const method = 'mcpServer/elicitation/request';
  const schema = { type: 'object', additionalProperties: false, properties: {
    integerEnum: { type: 'integer', title: '정수 선택', enum: [0, 2] },
    numberEnum: { type: 'number', title: '실수 선택', enum: [0.5, 2.5] },
    booleanEnum: { type: 'boolean', title: '불리언 선택', enum: [false, true] },
    emptyText: { type: 'string', title: '빈 문자열', minLength: 0 },
    emptyEnum: { type: 'string', title: '빈 문자열 선택', enum: ['', '문자열'] },
    text: { type: 'string', title: '문자열' }, integer: { type: 'integer', title: '정수' },
    boolean: { type: 'boolean', title: '불리언' }, stringEnum: { type: 'string', title: '문자열 선택', enum: ['첫째', '둘째'] },
    constant: { type: 'integer', title: '상수 선택', oneOf: [{ const: 0 }, { const: 2 }] },
    optional: { type: 'string', title: '선택 문자열' },
  } };
  schema.required = Object.keys(schema.properties).filter((key) => key !== 'optional');
  const prompt = readPrompt(method, 'typed-form', { serverName: '합성 앱', mode: 'openai/form', message: '값 보존 시험', requestedSchema: schema }, new Map());
  const content = { integerEnum: 0, numberEnum: 0.5, booleanEnum: false, emptyText: '', emptyEnum: '', text: '합성 문자열', integer: 7, boolean: false, stringEnum: '둘째', constant: 0 };
  try {
    await page.exposeFunction('verifyPromptAnswer', (id, answer) => { assert.equal(id, prompt.id); return promptReply({ requestId: id, method, prompt }, answer); });
    await page.setContent('<!doctype html><html lang="ko"><meta charset="utf-8"><div id="root"></div></html>');
    await page.addScriptTag({ content: script }); await page.evaluate((value) => window.showPrompts([value]), prompt);
    for (const label of ['정수 선택', '실수 선택', '불리언 선택', '빈 문자열 선택', '상수 선택']) await page.getByLabel(`${label} (필수)`, { exact: true }).selectOption({ index: 1 });
    await page.getByLabel('문자열 (필수)', { exact: true }).fill(content.text); await page.getByLabel('정수 (필수)', { exact: true }).fill('7');
    await page.getByLabel('불리언 (필수)', { exact: true }).selectOption('false'); await page.getByLabel('문자열 선택 (필수)', { exact: true }).selectOption({ label: '둘째' });
    await page.getByRole('button', { name: '입력 내용 보내기', exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.attempts.length)).toBe(1);
    assert.deepEqual((await page.evaluate(() => window.attempts))[0], { id: prompt.id, answer: { response: content } });
    await expect.poll(() => page.evaluate(() => window.answers.length)).toBe(1);
    assert.deepEqual(await page.evaluate(() => window.replies), [{ action: 'accept', content }]);
    // 사용자에게 보인 문자열을 지웠다면 명시적 빈 문자열이며, 미입력 선택 항목과 다르다.
    await page.getByLabel('선택 문자열', { exact: true }).fill('지울 문자열'); await page.getByLabel('선택 문자열', { exact: true }).fill('');
    await page.getByLabel('빈 문자열 (필수)', { exact: true }).fill('지울 문자열'); await page.getByLabel('빈 문자열 (필수)', { exact: true }).fill('');
    await page.getByRole('button', { name: '입력 내용 보내기', exact: true }).click(); await expect.poll(() => page.evaluate(() => window.answers.length)).toBe(2);
    assert.deepEqual((await page.evaluate(() => window.replies))[1], { action: 'accept', content: { ...content, optional: '' } });
    // 선택 취소는 빈 enum 값과 구별하고, 서버는 빠진 필수 항목을 계속 거절한다.
    await page.getByLabel('빈 문자열 선택 (필수)', { exact: true }).selectOption({ index: 0 }); await page.getByRole('button', { name: '입력 내용 보내기', exact: true }).click();
    await expect(page.getByRole('alert')).toHaveText('입력 내용을 확인하세요.'); assert.equal((await page.evaluate(() => window.answers)).length, 2);
    await page.getByLabel('빈 문자열 선택 (필수)', { exact: true }).selectOption({ index: 1 }); await page.getByRole('button', { name: '입력 내용 보내기', exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.answers.length)).toBe(3);
    await expect(page.getByRole('alert')).toHaveCount(0);
    assert.deepEqual((await page.evaluate(() => window.replies))[2], { action: 'accept', content: { ...content, optional: '' } });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.COMPANION_EVIDENCE_DIR) {
      await mkdir(process.env.COMPANION_EVIDENCE_DIR, { recursive: true }); await page.screenshot({ path: join(process.env.COMPANION_EVIDENCE_DIR, `form-value-types-${width}.png`), fullPage: true });
    }
  } finally { await page.close(); }
});
