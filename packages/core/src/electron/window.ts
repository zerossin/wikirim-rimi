import { dirname, isAbsolute, relative, sep } from 'node:path';
import { readFile, realpath } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { BrowserWindow } from 'electron';
import { bindCompanionIpc, type CompanionServices } from './ipc.js';

export const companionCsp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; frame-ancestors 'none'";

/** 패키지에 포함된 로컬 HTML만 연다. 임의 URL·preload·webPreferences는 입력으로 받지 않는다. */
export async function createCompanionWindow(options: { readonly rendererFile: string; readonly services: CompanionServices; readonly show?: boolean }): Promise<BrowserWindow> {
  if (!isAbsolute(options.rendererFile) || !options.rendererFile.endsWith('.html')) throw new Error('화면 파일의 절대 경로가 필요합니다.');
  // file:// 응답 헤더만으로는 CSP가 보장되지 않는다. head 첫 항목으로 정책을 요구한다.
  const html = await readFile(options.rendererFile, 'utf8');
  const head = html.match(/^(?:<!doctype html>\s*)?<html(?: lang="[a-zA-Z-]+")?>\s*<head>\s*/i)?.[0];
  if (!head || !html.slice(head.length).startsWith(`<meta http-equiv="Content-Security-Policy" content="${companionCsp}">`)) {
    throw new Error('화면에 보안 정책이 필요합니다.');
  }
  const { app, BrowserWindow, ipcMain, session } = await import('electron');
  await app.whenReady();
  const rendererUrl = pathToFileURL(options.rendererFile).href;
  // persist: 접두사를 쓰지 않아 쿠키·캐시를 디스크에 남기지 않는다.
  const isolated = session.fromPartition(`companion-${crypto.randomUUID()}`);
  isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  isolated.setPermissionCheckHandler(() => false);
  isolated.on('will-download', (event) => event.preventDefault());
  isolated.webRequest.onHeadersReceived((details, callback) => callback({ responseHeaders: {
    ...details.responseHeaders, 'Content-Security-Policy': [companionCsp],
  } }));
  // 로컬 화면과 정적 자원 외 요청은 차단한다. file://도 화면 폴더 밖은 허용하지 않는다.
  const assetRoot = await realpath(dirname(options.rendererFile));
  isolated.webRequest.onBeforeRequest(async (details, callback) => {
    try {
      const url = new URL(details.url);
      if (url.protocol !== 'file:') { callback({ cancel: true }); return; }
      const target = await realpath(fileURLToPath(url));
      const path = relative(assetRoot, target);
      callback({ cancel: isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`) });
    } catch { callback({ cancel: true }); }
  });
  const window = new BrowserWindow({ width: 1280, height: 800, show: options.show ?? true,
    webPreferences: { session: isolated, preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
      contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true,
      allowRunningInsecureContent: false, webviewTag: false, navigateOnDragDrop: false },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.on('will-frame-navigate', (event) => event.preventDefault());
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());
  try {
    bindCompanionIpc(ipcMain, window, rendererUrl, options.services);
    await window.loadURL(rendererUrl);
    return window;
  } catch (error) {
    window.destroy();
    throw error;
  }
}
