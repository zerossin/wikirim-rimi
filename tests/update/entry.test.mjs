import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { _electron as electron } from 'playwright';
import electronPath from 'electron';
import { openSqliteMemoryStore } from '@companion/core';
import { acquire } from '../../scripts/codex/acquire.mjs';
import { stageApp } from '../../scripts/packaging/package.mjs';

const source = { serverId: 'https://synthetic.invalid', accountId: 'synthetic', rootId: '1', viewId: '1' };
const scope = { source, conversationId: 'second', modeId: 'normal', branchId: 'main' };
const target = `${process.platform}-${process.arch}`;
const runtime = resolve(process.env.COMPANION_CODEX_BUNDLE ?? `out/codex/${target}`);
const buildApp = promisify(execFile)(process.execPath, ['apps/wikirim/build.mjs'], { windowsHide: true });
// 다른 시험의 병렬 취득과 무관하게, 런타임을 준비한 뒤 같은 묶음을 연결·검증한다.
before(() => acquire({ target, out: runtime }), { timeout: 240_000 });

async function launchFixture(t, mode) {
  await buildApp; await mkdir('out', { recursive: true });
  const root = await mkdtemp(resolve('out/c9-entry-')); const stage = join(root, 'app'); const data = join(root, 'user-data');
  await mkdir(data);
  const config = { productName: '위키림 Companion', updateFeed: 'https://updates.synthetic.invalid/', appId: 'synthetic' };
  const prefix = `
    import { app as testApp, dialog as testDialog, autoUpdater as testNative } from 'electron';
    import { createRequire as testRequire } from 'node:module';
    import { existsSync as testExists } from 'node:fs';
    import { UpdateController as TestController } from '@companion/core/electron';
    Object.defineProperty(testApp, 'isPackaged', { get: () => true });
    Object.defineProperty(process, 'resourcesPath', { value: ${JSON.stringify(root)} });
    testApp.setPath('userData', ${JSON.stringify(data)});
    globalThis.notices = []; globalThis.installCalls = 0;
    testDialog.showMessageBox = async (_window, options) => { globalThis.notices.push(options.message); return { response: 0 }; };
    const oldBegin = TestController.prototype.beginActivity;
    TestController.prototype.beginActivity = function() { globalThis.testUpdates = this; return oldBegin.call(this); };
    const { autoUpdater: engine } = testRequire(new URL('./node_modules/@companion/core/package.json', import.meta.url))('electron-updater');
    engine.checkForUpdates = async () => engine.emit('update-available', { version: '0.1.1' });
    engine.downloadUpdate = async () => engine.emit('update-downloaded', { version: '0.1.1' });
    engine.quitAndInstall = () => {
      globalThis.installCalls++; globalThis.markerAtInstall = testExists(${JSON.stringify(join(data, 'companion.sqlite.updating'))});
      const fail = () => { engine.emit('error', new Error('PRIVATE installer')); testNative.emit('before-quit-for-update'); testApp.quit(); };
      ${mode === 'async' ? 'setImmediate(fail);' : 'fail();'}
    };
  `;
  // 운영 패키지와 같은 external 규칙·코어·의존성 배치다. 외부 코어 URL로 치환하지 않는다.
  await stageApp(stage, config, target, '0.1.0', prefix + await readFile('apps/wikirim/packaging/main.mjs', 'utf8'));
  await symlink(runtime, join(root, 'codex'), process.platform === 'win32' ? 'junction' : 'dir');
  const memory = await openSqliteMemoryStore(join(data, 'companion.sqlite'));
  await memory.appendMessage({ id: 'retained', scope, role: 'user', text: '복구 전 합성 자료', createdAt: '2026-11-01T00:00:00Z', evidence: [] }); await memory.close();
  await writeFile(join(data, 'wikirim-v1.json'), JSON.stringify({ version: 1, data: { source, connection: null, maps: {}, threads: {},
    conversations: [{ scope: { ...scope, conversationId: 'first' }, title: '합성 첫 대화' }, { scope, title: '합성 둘째 대화' }] } }));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const application = await electron.launch({ executablePath: electronPath, args: [join(stage, 'main.mjs')], env, timeout: 20_000 });
  t.after(async () => { await application.close(); await rm(root, { recursive: true, force: true, maxRetries: 3 }); });
  const page = await application.firstWindow({ timeout: 10_000 }); page.setDefaultTimeout(10_000);
  await page.getByRole('heading', { name: '세계관과 대화를 이어 보세요' }).waitFor();
  await page.evaluate(() => window.wikirim.getState());
  return { application, page, data, stage };
}

test('일반 패키지와 같은 스테이징에서 세 worker·두 preload·Codex·업데이트 메뉴를 연다', { timeout: 60_000 }, async (t) => {
  const { application, page, stage } = await launchFixture(t);
  const state = await page.evaluate(async () => ({ app: await window.wikirim.getState(), auth: await window.companion.getAuthState(), process: typeof process }));
  assert.equal(state.process, 'undefined'); assert.equal(state.app.scope.conversationId, 'first');
  assert.equal(state.auth.status, 'signed-out', JSON.stringify(state.auth));
  assert.ok((await readFile(join(stage, 'main.mjs'), 'utf8')).includes('from "@companion/core"'));
  assert.deepEqual(await application.evaluate(({ Menu }) => Menu.getApplicationMenu().items[0].submenu.items.map((item) => item.label)), ['업데이트 확인', '종료']);
  const evidence = resolve(process.env.COMPANION_EVIDENCE_DIR ?? 'out/c9-screenshots'); await mkdir(evidence, { recursive: true });
  for (const [width, height] of [[1280, 800], [375, 812]]) {
    await page.setViewportSize({ width, height });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: join(evidence, `regular-app-${width}.png`) });
  }
});

for (const mode of ['sync', 'async']) test(`일반 앱의 ${mode} 설치 실패에서 활동·자료·선택·초안·창을 보존한다`, { timeout: 60_000 }, async (t) => {
  const { application, page, data } = await launchFixture(t, mode);
  await page.getByRole('button', { name: '합성 둘째 대화', exact: true }).click();
  await page.getByRole('button', { name: '새 변경안 작성', exact: true }).click();
  await page.getByLabel('제목', { exact: true }).fill('복구할 합성 초안');
  await page.getByLabel('본문', { exact: true }).fill('보존할 합성 내용');
  const blocked = await application.evaluate(async ({ Menu }) => {
    const updates = globalThis.testUpdates; const end = updates.beginActivity();
    await updates.check(); await updates.download();
    Menu.getApplicationMenu().items[0].submenu.items[0].click();
    await new Promise((resolve) => setImmediate(resolve));
    const installs = globalThis.installCalls; end(); return installs;
  });
  assert.equal(blocked, 0);
  const result = await application.evaluate(async ({ Menu }) => {
    await new Promise((resolve) => {
      const off = globalThis.testUpdates.subscribe((state) => { if (state.phase === 'error') { off(); setImmediate(resolve); } });
      Menu.getApplicationMenu().items[0].submenu.items[0].click();
    });
    return { notices: globalThis.notices, marker: globalThis.markerAtInstall, installs: globalThis.installCalls };
  });
  assert.equal(result.installs, 1); assert.equal(result.marker, true);
  assert.ok(result.notices.some((message) => /설치하지 못/.test(message))); assert.doesNotMatch(result.notices.join(' '), /PRIVATE/);
  assert.equal(existsSync(join(data, 'companion.sqlite.updating')), false);
  assert.equal(await page.getByLabel('제목', { exact: true }).inputValue(), '복구할 합성 초안');
  assert.equal(await page.getByLabel('본문', { exact: true }).inputValue(), '보존할 합성 내용');
  const state = await page.evaluate(async () => {
    await window.wikirim.remember({ messageId: 'retained', kind: 'preference', text: '복구 후 합성 기억' });
    return { app: await window.wikirim.getState(), message: await window.wikirim.readMessage('retained') };
  });
  assert.equal(state.app.scope.conversationId, 'second'); assert.equal(state.app.memories[0].text, '복구 후 합성 기억');
  assert.equal(state.message.text, '복구 전 합성 자료'); assert.equal(application.windows().length, 1);
  assert.equal(application.process().exitCode, null);
});
