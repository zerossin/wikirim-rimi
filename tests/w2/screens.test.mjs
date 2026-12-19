import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { buildElectronEntry } from './electron-build.mjs';
import electronPath from 'electron';
import { _electron as electron, expect } from '@playwright/test';

test('실제 Electron의 첫 실행→연결→동기화→대화→웹 승인→설정놀이→초안과 375·1280 화면', { timeout: 90_000 }, async (t) => {
  const result = spawnSync(process.execPath, ['apps/wikirim/build.mjs'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
  const output = resolve('out/w2-electron-test');
  await mkdir(output, { recursive: true });
  await buildElectronEntry(output, new URL('./electron-entry.mjs', import.meta.url));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const application = await electron.launch({ executablePath: electronPath, args: [join(output, 'main.mjs'), '--force-device-scale-factor=1'], env, timeout: 30_000 });
  t.after(async () => {
    const directory = await application.evaluate(() => globalThis.w2.directory);
    await application.close();
    assert.match(directory, /companion-w2-/); await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    assert.equal(output, resolve('out/w2-electron-test')); await rm(output, { recursive: true, force: true, maxRetries: 3 });
  });
  const page = await application.firstWindow();
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  const evidence = process.env.COMPANION_EVIDENCE_DIR;
  const snapshot = async (name) => {
    for (const [width, height] of [[1280, 800], [375, 812]]) {
      await application.evaluate((_electron, size) => { globalThis.w2Window.setContentSize(size.width, size.height); }, { width, height });
      await page.setViewportSize({ width, height });
      await expect(page.locator('body')).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      if (name === 'w2-error') await page.getByRole('alert').scrollIntoViewIfNeeded();
      if (name === 'w2-source') await page.getByText('인용: synthetic-citation-1\n합성 편집 원문', { exact: true }).scrollIntoViewIfNeeded();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name}: 가로 넘침`);
      assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight]), [width, height]);
      if (evidence) {
        await mkdir(evidence, { recursive: true });
        const png = await application.evaluate(async (_electron, size) => {
          const shot = await globalThis.w2Window.webContents.capturePage({ x: 0, y: 0, ...size }, { stayHidden: true, stayAwake: true });
          return { size: shot.getSize(), png: shot.toPNG().toString('base64') };
        }, { width, height });
        assert.deepEqual(png.size, { width, height });
        await writeFile(join(evidence, `${name}-${width}.png`), Buffer.from(png.png, 'base64'));
      }
    }
    await application.evaluate(() => globalThis.w2Window.setContentSize(1280, 800));
    await page.setViewportSize({ width: 1280, height: 800 });
  };
  await expect(page.getByRole('heading', { name: '세계관과 대화를 이어 보세요' })).toBeVisible();
  await snapshot('w2-first-run');
  const boundary = await page.evaluate(() => ({ node: typeof require, process: typeof process,
    secret: typeof window.wikirim.getSecret, generic: typeof window.wikirim.invoke, keys: Object.keys(window.companion) }));
  assert.equal(boundary.node, 'undefined'); assert.equal(boundary.process, 'undefined'); assert.equal(boundary.secret, 'undefined'); assert.equal(boundary.generic, 'undefined');
  const origin = await application.evaluate(() => globalThis.w2.server.origin);
  await page.getByLabel('서버 주소').fill(origin); await page.getByRole('button', { name: '위키림 연결', exact: true }).click();
  await expect(page.getByRole('button', { name: '위키림 연결 해제' })).toBeEnabled();
  await page.getByRole('button', { name: 'ChatGPT 연결', exact: true }).click();
  await expect(page.getByLabel('대화 모델')).toHaveValue('synthetic-model');
  await page.getByLabel('숲', { exact: true }).selectOption('1');
  await page.getByRole('button', { name: '세계관 선택' }).click();
  await page.getByRole('button', { name: '동기화', exact: true }).click();
  await expect(page.getByText('처리 2 / 2개')).toBeVisible();
  await snapshot('w2-connected');
  await page.getByLabel('동반자 메시지',{exact:true}).fill('웹에서 이어진 합성 질문');
  await page.getByRole('button',{name:'보내기',exact:true}).click();
  await expect(page.getByText('계정 대화 응답',{exact:true})).toBeVisible();
  // 이전 앱의 기기 기록은 웹 대화에 합치지 않고 그대로 열 수 있다.
  await application.evaluate(()=>globalThis.w2.application.newConversation('normal'));
  await page.getByRole('button',{name:'대화 1',exact:true}).click();
  await application.evaluate(() => { globalThis.w2.provider.toolsNext = [
    { name: 'search_world', arguments: { query: '비정사 후보' } }, { name: 'get_document_source', arguments: { documentId: 1 } },
  ]; });
  await page.getByLabel('메시지', { exact: true }).fill('합성 주인공');
  await page.getByRole('button', { name: '보내기', exact: true }).click();
  await expect(page.getByText('합성 답변: 정사 자료를 참고했습니다.', { exact: true })).toBeVisible();
  await expect(page.locator('.companion-messages summary').filter({ hasText: '비정사 후보' })).toBeVisible();
  await application.evaluate(() => { globalThis.w2.provider.toolsNext = []; });
  await snapshot('w2-conversation');
  const source = page.locator('.companion-messages details').filter({ hasText: '합성 편집 원문' });
  await expect(source).toHaveCount(1); await source.locator('summary').click();
  await expect(source.locator('dd').nth(1)).toHaveText('11');
  await snapshot('w2-source');
  await source.locator('summary').click();
  await page.getByText('발화와 근거 작업', { exact: true }).click();
  await page.getByLabel('발화 선택').selectOption({ label: '나: 합성 주인공' });
  await page.getByRole('button', { name: '기억으로 저장' }).click();
  await page.getByLabel('발화 선택').selectOption({ label: 'AI: 합성 답변: 정사 자료를 참고했습니다.' });
  await page.getByLabel('기억 종류').selectOption('open-setting');
  await page.getByLabel('기억 내용').fill('원문 조회에서 얻은 합성 기억');
  await page.getByRole('button', { name: '기억으로 저장' }).click();
  await page.getByRole('button', { name: '기억', exact: true }).click();
  await expect(page.getByText('결정 · 확정', { exact: true })).toBeVisible();
  await expect(page.getByText('원문 조회에서 얻은 합성 기억', { exact: true })).toBeVisible();
  await snapshot('w2-memory');
  await page.getByRole('button', { name: '대화 1', exact: true }).click();
  await page.getByRole('button', { name: '새 변경안 작성' }).click();
  await page.getByLabel('대상 문서', { exact: true }).selectOption('1');
  await expect(page.getByLabel('제목', { exact: true })).toHaveValue('합성 주인공');
  await expect(page.getByLabel('본문', { exact: true })).toHaveValue('합성 편집 원문');
  await expect(page.getByText('기준 판: 11', { exact: true })).toBeVisible();
  await snapshot('w2-existing-edit');
  await page.getByLabel('대상 문서', { exact: true }).selectOption('');
  await expect(page.getByText('기준 판: 새 문서', { exact: true })).toBeVisible();
  await page.getByLabel('제목', { exact: true }).fill('합성 새 문서'); await page.getByLabel('본문', { exact: true }).fill('합성 변경 내용');
  await page.getByRole('button', { name: '설정', exact: true }).click(); await page.getByRole('button', { name: '대화', exact: true }).click();
  await page.getByRole('button', { name: '변경안', exact: true }).click();
  await expect(page.getByLabel('본문', { exact: true })).toHaveValue('합성 변경 내용');
  await page.getByRole('button', { name: '검사하고 변경안 만들기' }).click();
  await expect(page.getByRole('heading', { name: '변경안 비교' })).toBeVisible();
  await expect(page.getByText('합성 변경 내용\n서버 정규화', { exact: true })).toBeVisible();
  await snapshot('w2-comparison');
  await page.getByRole('button', { name: '승인하고 등록' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: '웹 승인 후 등록 확인' })).toBeVisible();
  await page.getByRole('button', { name: '설정', exact: true }).click(); await page.getByRole('button', { name: '대화', exact: true }).click();
  await expect(page.getByRole('button', { name: '웹 승인 후 등록 확인' })).toBeHidden();
  await page.getByRole('button', { name: '변경안', exact: true }).click();
  await expect(page.getByRole('button', { name: '웹 승인 후 등록 확인' })).toBeVisible();
  await snapshot('w2-web-approval');
  await application.evaluate(async () => {
    const state = await globalThis.w2.application.getState();
    globalThis.w2.server.state.views.get(state.comparison.id).status = 'APPROVED';
  });
  await page.getByRole('button', { name: '웹 승인 후 등록 확인' }).click();
  await expect(page.getByText(/등록 완료\. 판: 99/)).toBeVisible();
  await snapshot('w2-applied');
  await page.getByRole('button', { name: '새 설정놀이' }).click();
  await expect(page.getByText(/설정놀이: 정사만/)).toBeVisible();
  await page.getByLabel('메시지', { exact: true }).fill('합성 놀이 가정'); await page.getByRole('button', { name: '보내기', exact: true }).click();
  await expect(page.getByText('합성 답변: 정사 자료를 참고했습니다.', { exact: true })).toBeVisible();
  await snapshot('w2-play');
  // 화면 전환에도 펼침 상태가 남으므로 닫혀 있을 때만 연다.
  if (!await page.locator('details.message-actions').evaluate((element) => element.open)) await page.getByText('발화와 근거 작업', { exact: true }).click();
  await page.getByLabel('발화 선택').selectOption({ label: '나: 합성 놀이 가정' });
  await page.getByRole('button', { name: '변경안으로 보내기' }).click();
  await expect(page.getByRole('heading', { name: '변경안 작성' })).toBeVisible();
  await expect(page.getByLabel('본문', { exact: true })).toHaveValue('합성 놀이 가정');
  await snapshot('w2-play-draft');
  await application.evaluate(() => globalThis.w2Window.setContentSize(375, 812));
  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByRole('button', { name: '세계관과 대화 목록', exact: true }).focus();
  await page.keyboard.press('Enter'); await expect(page.getByLabel('숲', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '세계관과 대화 목록', exact: true }).focus();
  await page.keyboard.press('Space'); await expect(page.getByLabel('숲', { exact: true })).toBeHidden();
  await application.evaluate(() => { globalThis.w2.server.state.syntaxValid = false; });
  await page.getByLabel('제목', { exact: true }).fill('합성 오류 확인');
  await page.getByRole('button', { name: '검사하고 변경안 만들기' }).click();
  await expect(page.getByRole('alert')).toContainText('요청을 완료하지 못했습니다');
  await expect(page.getByRole('alert')).toBeInViewport();
  await expect(page.getByLabel('본문', { exact: true })).toHaveValue('합성 놀이 가정');
  await snapshot('w2-error');
  await page.getByRole('button', { name: '대화 1', exact: true }).click();
  await application.evaluate(() => { globalThis.w2.server.state.excludedIds = [1]; globalThis.w2.advance(); });
  await page.getByRole('button', { name: '동기화', exact: true }).click();
  // 제외한 원문 외에 새로 등록한 문서도 완전 목록에 남는다.
  await expect(page.getByText('처리 2 / 2개')).toBeVisible();
  await page.getByRole('button', { name: '기억', exact: true }).click();
  await expect(page.getByText('결정 · 확정', { exact: true })).toBeVisible();
  await expect(page.getByText('원문 조회에서 얻은 합성 기억', { exact: true })).toHaveCount(0);
  await snapshot('w2-source-recalled');
  const visible = await page.locator('body').innerText(); assert.equal(visible.includes('wkm_'), false); assert.equal(visible.includes('code_verifier'), false);
  assert.deepEqual(errors, []);
});
