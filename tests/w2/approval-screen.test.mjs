import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { buildElectronEntry } from './electron-build.mjs';
import electronPath from 'electron';
import { _electron as electron, expect } from '@playwright/test';

test('Electron 양식·본인 확인·미등록 승인 카드의 입력을 preload·IPC·제공자까지 전달한다', { timeout: 60_000 }, async (t) => {
  const built = spawnSync(process.execPath, ['apps/wikirim/build.mjs'], { encoding: 'utf8', timeout: 30_000, windowsHide: true }); assert.equal(built.status, 0, built.stderr);
  const output = resolve(`out/w2-approval-${process.pid}`); await mkdir(output, { recursive: true });
  t.after(async () => { assert.ok(output.startsWith(resolve('out') + (process.platform === 'win32' ? '\\' : '/'))); await rm(output, { recursive: true, force: true, maxRetries: 3 }); });
  const entry = new URL('./electron-entry.mjs', import.meta.url);
  await buildElectronEntry(output, entry);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const application = await electron.launch({ executablePath: electronPath, args: [join(output, 'main.mjs')], env, timeout: 30_000 });
  t.after(async () => {
    const directory = await application.evaluate(() => globalThis.w2.directory); await application.close();
    assert.match(directory, /companion-w2-/); await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const page = await application.firstWindow(); const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  await application.evaluate(async () => {
    const f = globalThis.w2; await f.application.loginAi(); await f.connect();
    f.provider.promptsNext = [
      { id: 'standard-form', kind: 'form', server: '합성 외부 앱', message: '이름을 입력해 주세요.', schema: { type: 'object', properties: { name: { type: 'string', title: '이름' } }, required: ['name'] } },
      { id: 'verification', kind: 'provider-request', method: 'mcpServer/elicitation/request', params: { mode: 'openai/userVerification', challenge: 'synthetic-challenge' } },
      { id: 'unknown', kind: 'provider-request', method: 'future/requestApproval', params: { command: '합성 작업' } },
    ];
  });
  await page.getByRole('button', { name: '대화', exact: true }).click();
  await page.getByLabel('메시지', { exact: true }).fill('승인 요청 시험'); await page.getByRole('button', { name: '보내기', exact: true }).click();
  await expect(page.getByRole('heading', { name: '외부 앱의 입력 요청' })).toBeVisible();
  await page.getByLabel('이름 (필수)').fill('합성 입력'); await page.getByRole('button', { name: '입력 내용 보내기', exact: true }).click();
  await expect(page.getByText(/synthetic-challenge/)).toBeVisible();
  await page.getByLabel('회신 내용 (JSON)').fill('{"proof":"synthetic-proof"}'); await page.getByRole('button', { name: '입력 내용 보내기', exact: true }).click();
  await expect(page.getByText(/future\/requestApproval/)).toBeVisible(); await page.getByRole('button', { name: '거절', exact: true }).click();
  await expect(page.locator('.companion-prompts')).toHaveCount(0);
  const answers = await application.evaluate(() => globalThis.w2.provider.calls.filter(([name]) => name === 'answer').map(([, value]) => value.answer));
  assert.deepEqual(answers, [{ response: { name: '합성 입력' } }, { response: { proof: 'synthetic-proof' } }, { decision: 'deny' }]); assert.deepEqual(errors, []);
});
