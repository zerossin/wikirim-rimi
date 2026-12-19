import { existsSync } from 'node:fs';
import { app, BrowserWindow, dialog } from 'electron';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bindCompanionUpdates, createCompanionWindow, createCompanionSecretStore } from '@companion/core/electron';
import { openSqliteMemoryStore } from '@companion/core';
import { launchLocalMcp } from '../src/mcp/main.ts';
import { launchWikirim } from '../src/bootstrap.ts';

const config = JSON.parse(await readFile(new URL('./release.json', import.meta.url), 'utf8'));
// 합성 설치 시험만 별도 자료 위치를 사용한다. 경로를 렌더러에 노출하지 않는다.
const smokeHome = config.testId ? join(app.getPath('temp'), 'companion-package-test', config.testId) : undefined;
// Preserve installed profiles and the OS key store across the product rename.
if (smokeHome) app.setPath('userData', smokeHome);
else if (config.productName === '리미 데스크톱') {
  const profiles = ['위키림 Companion','companion-wikirim',config.productName].map(name=>join(app.getPath('appData'),name));
  const profile = profiles.find(dir=>['companion.sqlite','wikirim-v1.json'].some(file=>existsSync(join(dir,file)))) ?? profiles[2];
  await mkdir(profile, {recursive:true});
  app.setPath('userData', profile);
}
app.setName(config.productName);

async function smoke(store, updates, closeStore) {
  const scope = { source: { serverId: 'synthetic', accountId: 'synthetic', rootId: 'synthetic', viewId: 'synthetic' }, conversationId: 'package', modeId: 'normal', branchId: 'main' };
  const previous = await store.listMessages(scope, 10);
  if (!previous.length) await store.appendMessage({ id: 'retained', scope, role: 'user', text: '합성 보존 자료', createdAt: new Date().toISOString(), evidence: [] });
  const secretStore = await createCompanionSecretStore();
  const runtimeVersion = process.versions.electron;
  const report = { version: app.getVersion(), packaged: app.isPackaged, sqlite: (await store.listMessages(scope, 10))[0]?.text,
    preserved: previous.length > 0, runtimeVersion, secrets: secretStore.persistence, platform: process.platform,
    source: config.source, sourceFingerprint: config.sourceFingerprint };
  await closeStore();
  await writeFile(join(smokeHome, `started-${app.getVersion()}.json`), JSON.stringify(report, null, 2));
  if (process.env.COMPANION_PACKAGE_SMOKE_UPDATE !== '1') { app.quit(); return; }
  await updates.check();
  if (updates.state.phase === 'idle') { app.quit(); return; }
  await updates.download();
  await writeFile(join(smokeHome, 'update.json'), JSON.stringify(updates.state));
  if (await updates.restart() !== 'requested') app.exit(2);
}

async function start() {
  await mkdir(app.getPath('userData'), { recursive: true });
  const storePath = join(app.getPath('userData'), 'memory.sqlite');
  let store = await openSqliteMemoryStore(storePath);
  let closePromise;
  const closeStore = async () => { closePromise ??= store.close(); await closePromise; };
  const recoverRestart = async () => {
    await closePromise?.catch(() => {});
    store = await openSqliteMemoryStore(storePath);
    closePromise = undefined;
  };
  const services = {
    isScopeAllowed: () => false,
    getAuthState: async () => ({ status: 'signed-out' }),
    listMessages: async () => [],
    sendMessage: async () => { throw new Error('연결이 필요합니다.'); },
    interrupt: async () => {},
    onMessage: () => () => {},
  };
  const window = await createCompanionWindow({ rendererFile: fileURLToPath(new URL('./index.html', import.meta.url)), services });
  const updates = await bindCompanionUpdates(window, { enabled: app.isPackaged && config.updateFeed !== null,
    prepareRestart: closeStore, recoverRestart, close: closeStore });
  app.on('window-all-closed', () => app.quit());
  if (smokeHome) await smoke(store, updates, closeStore);
}

const mcpIndex = process.argv.indexOf('--mcp');
async function launch() {
  if (mcpIndex >= 0) {
    return launchLocalMcp(() => app.getPath('userData'), process.argv.slice(mcpIndex + 1), () => app.quit());
  }
  if (!smokeHome && !app.requestSingleInstanceLock()) { app.quit(); return; }
  if (!smokeHome) app.on('second-instance', () => {
    const window = BrowserWindow.getAllWindows()[0];
    if (window?.isMinimized()) window.restore();
    window?.show(); window?.focus();
  });
  await app.whenReady();
  if (!smokeHome) {
    return launchWikirim({ releaseKey: config.releaseKey, updatesEnabled: config.updateFeed !== null });
  }
  return start();
}

// 최상위 await로 whenReady를 기다리면 Electron ESM 로딩과 준비가 서로 기다린다.
void launch().catch(async error => {
  if (mcpIndex >= 0) { console.error(error instanceof Error ? error.message : '로컬 MCP를 시작하지 못했습니다.'); app.exit(1); return; }
  if (smokeHome) await writeFile(join(smokeHome, 'startup-error.txt'), String(error));
  else dialog.showErrorBox('실행 오류', '앱을 시작하지 못했습니다. 설치 파일을 다시 확인해 주세요.');
  app.exit(1);
});
