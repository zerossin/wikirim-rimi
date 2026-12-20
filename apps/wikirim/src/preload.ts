import type { WikirimBridge } from './features/contracts.js';

// 단일 sandbox CommonJS 산출물로 빌드하며 Electron 외 런타임 import는 하지 않는다.
const { contextBridge, ipcRenderer } = require('electron') as typeof import('electron');
const invoke = (name: string, ...args: unknown[]) => ipcRenderer.invoke('wikirim:command', name, args);
const bridge: WikirimBridge = {
  getState: () => invoke('getState'),
  copyMcpCommand: (client) => invoke('copyMcpCommand', client),
  readMessage: (id) => invoke('readMessage', id),
  onState(listener) {
    if (typeof listener !== 'function') throw new Error('상태 수신 함수를 확인하세요.');
    const receive = (_event: Electron.IpcRendererEvent, state: Parameters<Parameters<WikirimBridge['onState']>[0]>[0]) => listener(state);
    ipcRenderer.on('wikirim:state', receive);
    return () => ipcRenderer.removeListener('wikirim:state', receive);
  },
  connectWiki: (server) => invoke('connectWiki', server), cancelWiki: () => invoke('cancelWiki'), disconnectWiki: () => invoke('disconnectWiki'),
  refreshWikis: () => invoke('refreshWikis'),
  loginAi: () => invoke('loginAi'), cancelAi: () => invoke('cancelAi'), logoutAi: () => invoke('logoutAi'),
  relay:(source,session,model,label)=>invoke('relay',source,session,model,label),
  personalSettings:(source,action,value)=>invoke('personalSettings',source,action,value),
  sharedChat: (source,body) => invoke('sharedChat',source,body),
  checkUpdates: () => invoke('checkUpdates'),
  sharedLink: (source,kind,id,rev,quote) => invoke('sharedLink',source,kind,id,rev,quote ?? ''),
  toggleConversationLink: () => invoke('toggleConversationLink'),
  selectWorld: (root, view) => invoke('selectWorld', root, view), synchronize: () => invoke('synchronize'), pauseSync: () => invoke('pauseSync'),
  newConversation: (mode) => invoke('newConversation', mode), selectConversation: (id) => invoke('selectConversation', id),
  selectModel: (id) => invoke('selectModel', id), selectEffort: (effort) => invoke('selectEffort', effort), answerPrompt: (id, answer) => invoke('answerPrompt', id, answer),
  selectMap: (ids) => invoke('selectMap', ids), remember: (input) => invoke('remember', input),
  startDraft: (id) => invoke('startDraft', id ?? null), editTarget: (id, body) => invoke('editTarget', id, body ?? null), propose: (draft) => invoke('propose', draft),
  approve: (item) => invoke('approve', item), confirmWeb: () => invoke('confirmWeb'), checkChange: () => invoke('checkChange'),
  revise: () => invoke('revise'), discard: () => invoke('discard'), openPreview: () => invoke('openPreview'),
  openEvidence: (id, index, cited) => invoke('openEvidence', id, index, cited), openResult: () => invoke('openResult'),
};
contextBridge.exposeInMainWorld('wikirim', Object.freeze(bridge));
