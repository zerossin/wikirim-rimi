import type { CompanionBridge } from './bridge.js';

// sandbox preload는 다른 파일을 require할 수 없다. Electron 외 런타임 import 금지.
const { contextBridge, ipcRenderer } = require('electron') as typeof import('electron');
const bridge: CompanionBridge = {
  getAuthState: () => ipcRenderer.invoke('companion:auth'),
  listMessages: (scope, limit) => ipcRenderer.invoke('companion:list', scope, limit),
  sendMessage: (input) => ipcRenderer.invoke('companion:send', input),
  interrupt: (scope) => ipcRenderer.invoke('companion:interrupt', scope),
  onMessage(listener) {
    if (typeof listener !== 'function') throw new Error('잘못된 입력입니다.');
    const receive = (_event: Electron.IpcRendererEvent, message: Parameters<Parameters<CompanionBridge['onMessage']>[0]>[0]) => listener(message);
    ipcRenderer.on('companion:message', receive);
    return () => ipcRenderer.removeListener('companion:message', receive);
  },
};
contextBridge.exposeInMainWorld('companion', Object.freeze(bridge));
