import { join } from 'node:path';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, clipboard, ipcMain, shell } from 'electron';
import type { BrowserWindow } from 'electron';
import { openSqliteMemoryStore, openSqliteRetrievalService, openSqliteSyncEngine } from '@companion/core';
import { bindCompanionUpdates, createCompanionSecretStore, createCompanionWindow } from '@companion/core/electron';
import type { UpdateController } from '@companion/core/electron';
import { WikirimApplication } from './features/application.js';
import { Preferences } from './features/preferences.js';
import { bindWikirimIpc } from './features/ipc.js';
import { mcpCommands } from './mcp/commands.js';

export async function openWikirimWindow(rendererFile: string, application: WikirimApplication, preloadFile: string, show = true): Promise<BrowserWindow> {
  const window = await createCompanionWindow({ rendererFile, services: application.services, show: false });
  try {
    const session = window.webContents.session;
    const preloadId = session.registerPreloadScript({ type: 'frame', filePath: preloadFile });
    const dispose = bindWikirimIpc(ipcMain, window, pathToFileURL(rendererFile).href, application);
    window.once('closed', () => { dispose(); session.unregisterPreloadScript(preloadId); });
    await window.loadURL(pathToFileURL(rendererFile).href);
    if (show) window.show();
    return window;
  } catch (error) { window.destroy(); throw error; }
}

/** 저장소를 다시 열어도 앱·화면·진행 중인 입력은 같은 객체를 사용한다. */
function currentService<T extends object>(current: () => T): T {
  return new Proxy({} as T, { get: (_target, key) => {
    const service = current(); const value = Reflect.get(service, key) as unknown;
    return typeof value === 'function' ? value.bind(service) : value;
  } });
}

async function openStores(database: string) {
  const memory = await openSqliteMemoryStore(database);
  let retrieval: Awaited<ReturnType<typeof openSqliteRetrievalService>> | undefined;
  try {
    retrieval = await openSqliteRetrievalService(database);
    const sync = await openSqliteSyncEngine(database, undefined, ['normal', 'play']);
    return { memory, retrieval, sync };
  } catch (error) { await Promise.allSettled([retrieval?.close(), memory.close()]); throw error; }
}

export async function launchWikirim(options: { releaseKey?: string; updatesEnabled?: boolean;  } = {}): Promise<void> {
  await app.whenReady();
  const data = app.getPath('userData');
  await mkdir(data, { recursive: true });
  const database = join(data, 'companion.sqlite');
  let stores = await openStores(database);
  const secrets = await createCompanionSecretStore();
  let updates: UpdateController | undefined;
  const application = new WikirimApplication({ memory: currentService(() => stores.memory), retrieval: currentService(() => stores.retrieval), sync: currentService(() => stores.sync),
    planHost: join(data, 'rimi-host-id'),
    secrets, preferences: new Preferences(join(data, 'wikirim-v1.json')), beginActivity: () => updates?.beginActivity() ?? (() => {}),
    mcp: { commands: mcpCommands(process.env.APPIMAGE ?? process.execPath, data, process.platform, app.isPackaged ? undefined : fileURLToPath(new URL('./mcp.mjs', import.meta.url))), copy: (command) => clipboard.writeText(command) },
    open: (url) => shell.openExternal(url) });
  await application.initialize();
  const updateMarker = `${database}.updating`;
  await rm(updateMarker, { force: true });
  const window = await openWikirimWindow(fileURLToPath(new URL('./renderer/index.html', import.meta.url)), application, fileURLToPath(new URL('./preload.cjs', import.meta.url)));
  let closing: Promise<void> | undefined;
  const closeStores = () => closing ??= (async () => {
    const results = await Promise.allSettled([stores.sync.close(), stores.retrieval.close(), stores.memory.close()]);
    const failed = results.find((result) => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  })();
  updates = await bindCompanionUpdates(window, {
    ...(options.releaseKey ? {releaseKey:options.releaseKey} : {}),
    enabled: options.updatesEnabled ?? false,
    prepareRestart: async () => { await writeFile(updateMarker, '1', { mode: 0o600 }); await application.suspend(); await closeStores(); },
    recoverRestart: async () => {
      await closeStores().catch(() => {});
      stores = await openStores(database); closing = undefined;
      await application.resume();
      await rm(updateMarker, { force: true });
    },
    close: async () => {
      if (updates?.state.phase !== 'installing') { await application.close(); await secrets.clearMemory(); }
      await closeStores();
    },
  });
  app.on('window-all-closed', () => app.quit());
}
