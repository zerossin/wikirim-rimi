import type { BrowserWindow } from 'electron';
import { createUpdateController } from '../update/index.js';
import type { UpdateController } from '../update/index.js';

async function showUpdate(window: BrowserWindow, updates: UpdateController, background: boolean): Promise<void> {
  const { dialog } = await import('electron');
  await updates.check();
  if (window.isDestroyed()) return;
  if (background) {
    if (updates.state.phase === 'available') await updates.download();
    if (updates.state.phase !== 'ready' || !window.isFocused()) return;
  }
  if (updates.state.phase === 'available') {
    const answer = await dialog.showMessageBox(window, { message: updates.state.message, buttons: ['다운로드', '나중에'], cancelId: 1 });
    if (answer.response !== 0) return;
    await updates.download();
    if (window.isDestroyed()) return;
  }
  if (updates.state.phase !== 'ready') { await dialog.showMessageBox(window, { message: updates.state.message }); return; }
  const answer = await dialog.showMessageBox(window, { message: updates.state.message, buttons: ['재시작', '나중에'], cancelId: 1 });
  if (answer.response === 0 && await updates.restart() === 'blocked' && updates.state.phase === 'ready') {
    await dialog.showMessageBox(window, { message: '진행 중인 작업을 마친 뒤 다시 시도해 주세요.' });
  }
}

/** 일반 앱과 설치 진단이 같은 업데이트 메뉴·복구·종료 관문을 사용한다. */
export async function bindCompanionUpdates(window: BrowserWindow, options: {
  releaseKey?: string; enabled: boolean; prepareRestart: () => Promise<void>; recoverRestart: () => Promise<void>; close: () => Promise<void>;
}): Promise<UpdateController> {
  const { app, autoUpdater: nativeUpdater, dialog, Menu } = await import('electron');
  const updates = createUpdateController(options);
  let previous = updates.state.phase; let updateQuit = false; let quitting = false; let closing = false;
  const unsubscribe = updates.subscribe((state) => {
    const restored = previous === 'recovering'; previous = state.phase;
    if (restored) void dialog.showMessageBox(window, { message: state.message });
  });
  let checking = false;
  let announced = '';
  const check = async (background: boolean) => {
    if (checking || closing || window.isDestroyed() || (background && updates.state.phase === 'ready' && announced === updates.state.version)) return;
    checking = true;
    try {
      await showUpdate(window, updates, background);
      if (updates.state.phase === 'ready' && !window.isDestroyed() && window.isFocused()) announced = updates.state.version ?? '';
    } finally { checking = false; }
  };
  if (options.enabled && app.isPackaged) {
    const first = setTimeout(() => void check(true), 15000);
    const periodic = setInterval(() => void check(true), 6 * 60 * 60 * 1000);
    const focus = () => { if (updates.state.phase === 'ready') void check(true); };
    window.on('focus', focus);
    window.once('closed', () => { clearTimeout(first); clearInterval(periodic); window.off('focus', focus); });
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: '앱', submenu: [
    { id: 'check-updates', label: '업데이트 확인', click: () => { void check(false); } }, { role: 'quit', label: '종료' },
  ] }]));
  const beforeUpdate = () => { updateQuit = true; };
  const beforeQuit = (event: Electron.Event) => {
    if (updateQuit && updates.state.phase !== 'installing') { event.preventDefault(); updateQuit = false; return; }
    if (quitting) return;
    event.preventDefault();
    if (closing) return;
    closing = true;
    void options.close().then(() => {
      if (updateQuit && updates.state.phase !== 'installing') { updateQuit = false; return; }
      quitting = true; app.quit();
    }).catch(() => { void dialog.showMessageBox(window, { message: '작업을 마무리하지 못했습니다. 잠시 후 다시 종료하세요.' }); })
      .finally(() => { closing = false; });
  };
  nativeUpdater.on('before-quit-for-update', beforeUpdate);
  app.on('before-quit', beforeQuit);
  app.once('will-quit', () => { unsubscribe(); nativeUpdater.off('before-quit-for-update', beforeUpdate); app.off('before-quit', beforeQuit); });
  return updates;
}
