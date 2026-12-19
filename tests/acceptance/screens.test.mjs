import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import electronPath from 'electron';
import { _electron as electron, expect } from '@playwright/test';
import { evidence } from './support.mjs';

const output = resolve(`out/t0-electron-${process.pid}`);
before(async () => {
  const built = spawnSync(process.execPath, ['apps/wikirim/build.mjs'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(built.status, 0, built.stderr);
  await mkdir(output, { recursive: true });
  const entry = new URL('../w2/electron-entry.mjs', import.meta.url);
  await build({ entryPoints: [fileURLToPath(entry)], outfile: join(output, 'main.mjs'), bundle: true, format: 'esm', platform: 'node', packages: 'external',
    define: { 'import.meta.url': JSON.stringify(entry.href) }, plugins: [{ name: '현재-작업-가지-코어', setup(builder) {
      builder.onResolve({ filter: /^@companion\/core(?:\/electron)?$/ }, ({ path }) => ({
        path: new URL(path.endsWith('/electron') ? '../../packages/core/dist/electron/index.js' : '../../packages/core/dist/index.js', import.meta.url).href,
        external: true,
      }));
    } }] });
});
after(async () => {
  assert.equal(output, resolve(`out/t0-electron-${process.pid}`));
  await rm(output, { recursive: true, force: true, maxRetries: 3 });
});

for (const [width, height] of [[1280, 800], [375, 812]]) {
  test(`합성 Electron 수용: ${width}px에서 연결·근거·기억·등록·오류·설정놀이를 직접 조작한다`, { timeout: 120_000 }, async (t) => {
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const application = await electron.launch({ executablePath: electronPath, args: [join(output, 'main.mjs'), '--force-device-scale-factor=1'], env, timeout: 30_000 });
    t.after(async () => {
      const directory = await application.evaluate(() => globalThis.w2.directory);
      await application.close();
      assert.match(directory, /companion-w2-/);
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    });
    const page = await application.firstWindow(); const errors = []; const screenshots = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await expect(page.getByRole('heading', { name: '세계관과 대화를 이어 보세요' })).toBeVisible();
    await application.evaluate((_electron, size) => globalThis.w2Window.setContentSize(size.width, size.height), { width, height });
    // Windows의 DPI 반올림과 별개로 CSS viewport를 정확히 고정한다.
    await page.setViewportSize({ width, height });

    async function snapshot(name, locator) {
      if (locator) await locator.scrollIntoViewIfNeeded();
      await page.evaluate(() => document.fonts.ready);
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight]), [width, height]);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name}: 가로 넘침`);
      if (!process.env.COMPANION_EVIDENCE_DIR) return;
      const captured = await application.evaluate(async (_electron, size) => {
        const image = await globalThis.w2Window.webContents.capturePage({ x: 0, y: 0, ...size }, { stayHidden: true, stayAwake: true });
        return { size: image.getSize(), png: image.toPNG().toString('base64') };
      }, { width, height });
      assert.deepEqual(captured.size, { width, height });
      const data = Buffer.from(captured.png, 'base64'); const file = `t0-${name}-${width}.png`;
      await mkdir(process.env.COMPANION_EVIDENCE_DIR, { recursive: true });
      await writeFile(join(process.env.COMPANION_EVIDENCE_DIR, file), data);
      screenshots.push({ file, viewport: { width, height }, sha256: createHash('sha256').update(data).digest('hex') });
    }
    async function navigation(action) {
      const toggle = page.getByRole('button', { name: '세계관과 대화 목록', exact: true });
      if (width === 375 && await toggle.getAttribute('aria-expanded') === 'false') { await toggle.focus(); await page.keyboard.press('Enter'); }
      await action();
      if (width === 375 && await toggle.getAttribute('aria-expanded') === 'true') { await toggle.focus(); await page.keyboard.press('Space'); }
    }
    async function change(title) {
      await page.getByRole('button', { name: '대화', exact: true }).click();
      await page.getByRole('button', { name: '새 변경안 작성', exact: true }).click();
      await page.getByLabel('제목', { exact: true }).fill(title);
      await page.getByLabel('본문', { exact: true }).fill('합성 수용 본문');
      await page.getByRole('button', { name: '검사하고 변경안 만들기', exact: true }).click();
      await expect(page.getByRole('heading', { name: '변경안 비교', exact: true })).toBeVisible();
    }

    await snapshot('first-run');
    const boundary = await page.evaluate(() => ({ node: typeof require, process: typeof process, secret: typeof window.wikirim.getSecret, invoke: typeof window.wikirim.invoke }));
    assert.deepEqual(boundary, { node: 'undefined', process: 'undefined', secret: 'undefined', invoke: 'undefined' });
    const origin = await application.evaluate(() => globalThis.w2.server.origin);
    await page.getByLabel('서버 주소', { exact: true }).fill(origin);
    await page.getByRole('button', { name: '위키림 연결', exact: true }).click();
    await expect(page.getByRole('button', { name: '위키림 연결 해제', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'ChatGPT 연결', exact: true }).click();
    await expect(page.getByLabel('대화 모델', { exact: true })).toHaveValue('synthetic-model');
    await navigation(async () => {
      await page.getByLabel('숲', { exact: true }).selectOption('1');
      await page.getByRole('button', { name: '세계관 선택', exact: true }).click();
      await page.getByRole('button', { name: '동기화', exact: true }).click();
      await expect(page.getByText('처리 2 / 2개', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: '새 대화', exact: true }).click();
    });
    await expect(page.getByLabel('메시지', { exact: true })).toBeEnabled(); await snapshot('empty-conversation');
    await application.evaluate(() => { globalThis.w2.provider.toolsNext = [{ name: 'get_document_source', arguments: { documentId: 1 } }]; });
    await page.getByLabel('메시지', { exact: true }).fill('합성 주인공');
    await page.getByRole('button', { name: '보내기', exact: true }).click();
    await expect(page.getByText('합성 답변: 정사 자료를 참고했습니다.', { exact: true })).toBeVisible();
    const source = page.locator('.companion-messages details').filter({ hasText: '합성 편집 원문' });
    await source.locator('summary').click(); await expect(source.locator('dd').nth(1)).toHaveText('11');
    await snapshot('citation', source); await source.locator('summary').click();
    await application.evaluate(() => { globalThis.w2.provider.toolsNext = []; globalThis.w2.provider.slow = true; });
    await page.getByLabel('메시지', { exact: true }).fill('합성 후속 질문');
    await page.getByRole('button', { name: '보내기', exact: true }).click();
    await expect(page.getByRole('button', { name: '중단', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: '중단', exact: true }).click();
    const interrupted = page.locator('.companion-messages .companion-text').filter({ hasText: '[응답 중단]' });
    await expect(interrupted).toBeVisible();
    await snapshot('interrupted', interrupted);
    await application.evaluate(() => { globalThis.w2.provider.slow = false; });
    await page.getByText('발화와 근거 작업', { exact: true }).click();
    await page.getByLabel('발화 선택', { exact: true }).selectOption({ label: '나: 합성 주인공' });
    await page.getByLabel('기억 내용', { exact: true }).fill('다시 불러올 합성 결정');
    await page.getByRole('button', { name: '기억으로 저장', exact: true }).click();
    await page.getByRole('button', { name: '기억', exact: true }).click();
    await expect(page.getByText('다시 불러올 합성 결정', { exact: true })).toBeVisible();
    await snapshot('memory', page.getByText('다시 불러올 합성 결정', { exact: true }));
    await change('합성 새 문서');
    await expect(page.getByText('합성 수용 본문\n서버 정규화', { exact: true })).toBeVisible();
    await snapshot('comparison', page.getByRole('heading', { name: '변경안 비교', exact: true }));
    const approve = page.getByRole('button', { name: '승인하고 등록', exact: true });
    await snapshot('comparison-actions', approve); await expect(approve).toBeInViewport();
    await approve.focus(); await page.keyboard.press('Enter');
    const confirm = page.getByRole('button', { name: '웹 승인 후 등록 확인', exact: true });
    await expect(confirm).toBeVisible(); await snapshot('web-approval', confirm);
    await application.evaluate(async () => {
      const state = await globalThis.w2.application.getState();
      globalThis.w2.server.state.views.get(state.comparison.id).status = 'APPROVED';
    });
    await confirm.click(); await expect(page.getByText(/등록 완료\. 판: 99/)).toBeVisible();
    await snapshot('applied', page.getByText(/등록 완료\. 판: 99/));
    await change('합성 충돌'); await application.evaluate(() => { globalThis.w2.server.state.nextStatus = 'STALE'; });
    await page.getByRole('button', { name: '승인하고 등록', exact: true }).click();
    const conflict = page.getByText('기준 판이 바뀌었습니다. 새 변경안에서 다시 비교하세요.', { exact: true });
    await expect(conflict).toBeVisible(); await snapshot('conflict', conflict);
    await application.evaluate(() => { globalThis.w2.server.state.nextStatus = null; globalThis.w2.server.state.applyLost = true; });
    await change('합성 결과 불명'); await page.getByRole('button', { name: '승인하고 등록', exact: true }).click();
    const unknown = page.getByText('등록 결과를 확인할 수 없습니다. 등록 내역을 확인한 뒤 새 변경안을 여세요.', { exact: true });
    await expect(unknown).toBeVisible(); await expect(page.getByRole('button', { name: '승인하고 등록', exact: true })).toBeDisabled();
    await snapshot('unknown', unknown);
    const beforePlay = await application.evaluate(() => globalThis.w2.server.state.calls.filter(({ name }) => /^(apply|propose)_/.test(name)).length);
    await navigation(() => page.getByRole('button', { name: '새 설정놀이', exact: true }).click());
    await page.getByLabel('메시지', { exact: true }).fill('비정사 후보'); await page.getByRole('button', { name: '보내기', exact: true }).click();
    await expect(page.getByText('합성 답변: 정사 자료를 참고했습니다.', { exact: true })).toBeVisible();
    await expect(page.getByText(/설정놀이: 정사만/)).toBeVisible(); await snapshot('play', page.getByText(/설정놀이: 정사만/));
    assert.equal(await application.evaluate(() => globalThis.w2.server.state.calls.filter(({ name }) => /^(apply|propose)_/.test(name)).length), beforePlay);
    assert.deepEqual(errors, []);
    const shown = await page.locator('body').innerText(); assert.equal(/wkm_|wks_|code_verifier/.test(shown), false);
    await evidence(`screens-${width}`, { synthetic: true, viewport: { width, height }, screenshots, rendererErrors: errors, playWikiWrites: 0,
      liveChatGpt: '미검증: 합성 제공자', nativeOS: process.platform });
  });
}
