import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { _electron as electron } from 'playwright';
import { openSqliteMemoryStore } from '@companion/core';

test('실제 일반 패키지가 두 bridge·Codex·업데이트 복구를 사용한다', { skip: !process.env.COMPANION_PACKAGED_APP, timeout: 90_000 }, async (t) => {
  await mkdir('out', { recursive: true }); const data = await mkdtemp(resolve('out/installed-user-'));
  const source = { serverId: 'https://synthetic.invalid', accountId: 'synthetic', rootId: '1', viewId: '1' };
  const scope = { source, conversationId: 'retained', branchId: 'main', modeId: 'normal' };
  const memory = await openSqliteMemoryStore(join(data, 'companion.sqlite'));
  await memory.appendMessage({ id: 'before', scope, role: 'user', text: '설치판 합성 자료', createdAt: new Date().toISOString(), evidence: [] }); await memory.close();
  await writeFile(join(data, 'wikirim-v1.json'), JSON.stringify({ version: 1, data: { source, connection: null, maps: {}, threads: {}, conversations: [{ scope, title: '설치판 합성 대화' }] } }));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const application = await electron.launch({ executablePath: process.env.COMPANION_PACKAGED_APP,
    args: [`--user-data-dir=${data}`, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])], env, timeout: 25_000 });
  t.after(async () => { await application.close(); await rm(data, { recursive: true, force: true, maxRetries: 3 }); });
  const page = await application.firstWindow({ timeout: 10_000 }); page.setDefaultTimeout(10_000);
  await page.getByRole('heading', { name: '세계관과 대화를 이어 보세요' }).waitFor();
  const boot = await page.evaluate(async () => ({ state: await window.wikirim.getState(), auth: await window.companion.getAuthState(), process: typeof process }));
  assert.equal(boot.auth.status, 'signed-out'); assert.equal(boot.process, 'undefined'); assert.equal(boot.state.scope.conversationId, 'retained');
  await application.evaluate(({ app, dialog, autoUpdater }) => {
    const require = process.getBuiltinModule('module').createRequire(`${app.getAppPath()}/node_modules/@companion/core/package.json`);
    const { UpdateController } = require('@companion/core/electron'); const old = UpdateController.prototype.beginActivity;
    UpdateController.prototype.beginActivity = function() { globalThis.installedUpdates = this; return old.call(this); };
    const engine = require('electron-updater').autoUpdater; globalThis.installedNotices = [];
    dialog.showMessageBox = async (_window, options) => { globalThis.installedNotices.push(options.message); return { response: 0 }; };
    engine.checkForUpdates = async () => engine.emit('update-available', { version: '0.1.2' });
    engine.downloadUpdate = async () => engine.emit('update-downloaded', { version: '0.1.2' });
    engine.quitAndInstall = () => setImmediate(() => { engine.emit('error', new Error('PRIVATE synthetic')); autoUpdater.emit('before-quit-for-update'); app.quit(); });
  });
  await page.evaluate(() => window.wikirim.getState());
  const updatePhase = await application.evaluate(() => globalThis.installedUpdates.state.phase);
  assert.equal(updatePhase, 'idle', '시험 빌드는 --feed HTTPS로 만들어 일반 업데이트를 활성화하세요.');
  await page.getByRole('button', { name: '대화', exact: true }).click();
  await page.getByRole('button', { name: '새 변경안 작성', exact: true }).click();
  await page.getByLabel('제목', { exact: true }).fill('설치판 복구 초안'); await page.getByLabel('본문', { exact: true }).fill('설치판 입력 보존');
  await application.evaluate(async ({ Menu }) => {
    await new Promise((resolve) => {
      const off = globalThis.installedUpdates.subscribe((state) => { if (state.phase === 'error') { off(); setImmediate(resolve); } });
      Menu.getApplicationMenu().items[0].submenu.items[0].click();
    });
  });
  assert.equal(await page.getByLabel('제목', { exact: true }).inputValue(), '설치판 복구 초안');
  assert.equal(await page.getByLabel('본문', { exact: true }).inputValue(), '설치판 입력 보존');
  const restored = await page.evaluate(async () => {
    await window.wikirim.remember({ messageId: 'before', kind: 'preference', text: '설치판 복구 후 기억' });
    return { state: await window.wikirim.getState(), message: await window.wikirim.readMessage('before') };
  });
  assert.equal(restored.message.text, '설치판 합성 자료'); assert.equal(restored.state.memories[0].text, '설치판 복구 후 기억'); assert.equal(application.windows().length, 1);
  const notices = await application.evaluate(() => globalThis.installedNotices);
  assert.ok(notices.some((text) => /설치하지 못/.test(text))); assert.doesNotMatch(notices.join(' '), /PRIVATE/);
  const evidence = resolve(process.env.COMPANION_EVIDENCE_DIR ?? 'out/installed-evidence'); await mkdir(evidence, { recursive: true });
  for (const [width, height] of [[1280, 800], [375, 812]]) {
    await page.setViewportSize({ width, height }); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: join(evidence, `installed-${process.platform}-${width}.png`) });
  }
  await writeFile(join(evidence, `installed-${process.platform}.json`), JSON.stringify({ packagedExecutable: process.env.COMPANION_PACKAGED_APP,
    boot: boot.auth.status, bridges: ['companion', 'wikirim'], updatePhase, recovered: true, dataRetained: true, draftRetained: true, windows: 1, actualInstallerInvocations: 0 }, null, 2));
});
