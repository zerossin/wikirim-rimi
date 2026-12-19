import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import electronPath from 'electron';
import { _electron as electron } from 'playwright';
import { companionCsp, createCompanionWindow } from '@companion/core/electron';

test('실제 Electron에서 sandbox·CSP·제한된 preload·IPC·safeStorage와 창 종료를 확인한다', { timeout: 60_000 }, async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'companion-window-test-'));
  const core = pathToFileURL(resolve('packages/core/dist/electron/index.js')).href;
  const rendererFile = join(path, 'index.html');
  const head = `<!doctype html><html lang="ko"><head><meta http-equiv="Content-Security-Policy" content="${companionCsp}">`;
  await writeFile(join(path, 'ready.js'), 'window.bundleLoaded = true;');
  await writeFile(rendererFile, `${head}<meta charset="utf-8"><title>보안 경계 시험</title><script src="./ready.js" defer></script></head><body><h1>합성 시험 화면</h1><script>window.inlineExecuted = true</script></body></html>`);
  const invalid = join(path, 'invalid.html');
  await writeFile(invalid, '<html><head></head></html>');
  await assert.rejects(createCompanionWindow({ rendererFile: invalid, services: {} }), /보안 정책/);
  await assert.rejects(createCompanionWindow({ rendererFile: 'https://invalid.example', services: {} }), /절대 경로/);
  await writeFile(join(path, 'main.mjs'), `
    import { app } from 'electron';
    import { createCompanionWindow, createCompanionSecretStore } from ${JSON.stringify(core)};
    app.setPath('userData', ${JSON.stringify(join(path, 'user-data'))});
    app.on('window-all-closed', () => {});
    const scope = { source: { serverId: 'server', accountId: 'account', rootId: 'root', viewId: 'view' }, conversationId: 'chat', modeId: 'normal', branchId: 'main' };
    globalThis.testScope = scope;
    globalThis.delivered = [];
    globalThis.unsubscribed = false;
    globalThis.openSecrets = createCompanionSecretStore;
    const services = {
      isScopeAllowed: value => JSON.stringify(value) === JSON.stringify(scope),
      getAuthState: async () => ({ status: 'signed-in', accountLabel: '합성 계정', token: '합성 숨김 값' }),
      listMessages: async () => [],
      sendMessage: async input => { globalThis.delivered.push(input); },
      interrupt: async () => {},
      onMessage: listener => { globalThis.publish = listener; return () => { globalThis.unsubscribed = true; }; },
    };
    app.whenReady().then(async () => {
      globalThis.testWindow = await createCompanionWindow({ rendererFile: ${JSON.stringify(rendererFile)}, services, show: false });
    }).catch(error => { console.error(error); app.exit(1); });
  `);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const application = await electron.launch({ executablePath: electronPath, args: [join(path, 'main.mjs')], env, timeout: 25_000 });
  t.after(async () => {
    await application.evaluate(({ app }) => { app.removeAllListeners('window-all-closed'); });
    await application.close();
    await rm(path, { recursive: true, force: true });
  });
  const page = await application.firstWindow();
  const boundary = await page.evaluate(async () => ({
    keys: Object.keys(window.companion).sort(), node: typeof require, proc: typeof process, buffer: typeof Buffer,
    ipc: typeof window.companion.invoke, secret: typeof window.companion.getSecret,
    inline: window.inlineExecuted === true, bundle: window.bundleLoaded === true, auth: await window.companion.getAuthState(),
    popup: window.open('https://invalid.example') === null,
  }));
  assert.deepEqual(boundary, { keys: ['getAuthState', 'interrupt', 'listMessages', 'onMessage', 'sendMessage'],
    node: 'undefined', proc: 'undefined', buffer: 'undefined', ipc: 'undefined', secret: 'undefined', inline: false, bundle: true,
    auth: { status: 'signed-in', accountLabel: '합성 계정' }, popup: true });
  const scope = await application.evaluate(() => globalThis.testScope);
  await page.evaluate(async (scope) => {
    await window.companion.sendMessage({ scope, text: '합성 질문' });
    await window.companion.interrupt(scope);
    window.received = [];
    window.unsubscribe = window.companion.onMessage((...args) => window.received.push(args));
  }, scope);
  assert.equal(await application.evaluate(() => globalThis.delivered.length), 1);
  await application.evaluate(() => globalThis.publish({ id: 'm', scope: globalThis.testScope, role: 'assistant', text: '합성 응답', createdAt: 'now', evidence: [], secret: '합성 숨김 값' }));
  await page.waitForFunction(() => window.received.length === 1);
  assert.deepEqual(await page.evaluate(() => [window.received[0].length, window.received[0][0].secret]), [1, undefined]);
  await page.evaluate(() => window.unsubscribe());
  await application.evaluate(() => globalThis.publish({ id: 'm2', scope: globalThis.testScope, role: 'assistant', text: '합성 응답', createdAt: 'now', evidence: [] }));
  assert.equal(await page.evaluate(() => window.received.length), 1);
  const denied = await page.evaluate(async () => {
    const failures = [];
    for (const action of [() => window.companion.sendMessage({ scope: {}, text: 'x' }), () => fetch('https://invalid.example'),
      () => fetch('file:///C:/Windows/win.ini')]) {
      try { await action(); failures.push(false); } catch { failures.push(true); }
    }
    return failures;
  });
  assert.deepEqual(denied, [true, true, true]);
  const preferences = await application.evaluate(() => {
    const prefs = globalThis.testWindow.webContents.getLastWebPreferences();
    return { sandbox: prefs.sandbox, contextIsolation: prefs.contextIsolation, nodeIntegration: prefs.nodeIntegration, webviewTag: prefs.webviewTag };
  });
  assert.deepEqual(preferences, { sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false });
  await writeFile(join(path, 'attacker.cjs'), `const { ipcRenderer, contextBridge } = require('electron'); contextBridge.exposeInMainWorld('checkAttack', () => ipcRenderer.invoke('companion:auth').then(() => false, () => true));`);
  const attackerPromise = application.waitForEvent('window');
  await application.evaluate(async ({ BrowserWindow }, preload) => {
    const attacker = new BrowserWindow({ show: false, webPreferences: { preload, sandbox: true, contextIsolation: true } });
    globalThis.attacker = attacker;
    await attacker.loadURL('data:text/html,<title>대기</title>');
  }, join(path, 'attacker.cjs'));
  const attacker = await attackerPromise;
  await attacker.waitForLoadState();
  assert.equal(await attacker.evaluate(() => window.checkAttack()), true);
  // evaluate 응답 전에 창이 닫히면 Playwright 가 대상 종료로 실패한다. 닫기는 다음 차례로 미루고 종료 이벤트로 기다린다.
  const attackerClosed = attacker.waitForEvent('close');
  await application.evaluate(() => { setImmediate(() => globalThis.attacker.destroy()); });
  await attackerClosed;
  const nativeStorage = await application.evaluate(async ({ safeStorage }) => {
    if (!await safeStorage.isAsyncEncryptionAvailable()) return { available: false };
    const encrypted = await safeStorage.encryptStringAsync('합성 네이티브 비밀');
    const decrypted = await safeStorage.decryptStringAsync(encrypted);
    return { available: true, roundtrip: decrypted.result === '합성 네이티브 비밀', plaintext: encrypted.includes(Buffer.from('합성 네이티브 비밀')) };
  });
  if (process.platform === 'win32') assert.deepEqual(nativeStorage, { available: true, roundtrip: true, plaintext: false });
  else t.diagnostic(`네이티브 저장소: ${JSON.stringify(nativeStorage)}`);
  const stored = await application.evaluate(async () => {
    const key = { scope: globalThis.testScope.source, name: 'mcp-token' };
    const store = await globalThis.openSecrets();
    await store.set(key, '합성 통합 비밀');
    const reopened = await globalThis.openSecrets();
    return { persistence: store.persistence, restored: await reopened.get(key) };
  });
  if (process.platform === 'win32') assert.deepEqual(stored, { persistence: 'encrypted', restored: '합성 통합 비밀' });
  if (process.platform === 'linux') assert.deepEqual(stored, { persistence: 'memory', restored: undefined });
  if (process.env.COMPANION_EVIDENCE_DIR) {
    await mkdir(process.env.COMPANION_EVIDENCE_DIR, { recursive: true });
    for (const [width, height] of [[1280, 800], [375, 812]]) {
      const png = await application.evaluate(async (_electron, size) => {
        globalThis.testWindow.setContentSize(size.width, size.height);
        const image = await globalThis.testWindow.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
        return image.resize(size).toPNG().toString('base64');
      }, { width, height });
      await writeFile(join(process.env.COMPANION_EVIDENCE_DIR, `c2-${width}.png`), Buffer.from(png, 'base64'));
    }
  }
  const before = page.url();
  await page.evaluate(() => { location.href = 'https://invalid.example'; });
  assert.equal(page.url(), before);
  await application.evaluate(() => globalThis.testWindow.destroy());
  assert.equal(await application.evaluate(() => globalThis.unsubscribed), true);
});
