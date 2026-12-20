import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron';
import type { Draft, WikirimBridge } from './contracts.js';
import { record, string } from './contracts.js';
import type { WikirimApplication } from './application.js';
import type { AiPromptAnswer, JsonObject } from '@companion/core';
import type { Comparison } from '@companion/core/react';

// A native dialog returns focus to the renderer before the restart callback.
// Refreshes and long polls must not keep the updater busy. A relay acquires
// its own activity only after it receives a real generation request.
function isBackgroundCommand(name: string, args: unknown[]) {
  if (name === 'relay' || name === 'checkUpdates') return true;
  if (name === 'personalSettings') return args[1] === 'status';
  if (name !== 'sharedChat') return false;
  const action = record(args[1]).action;
  return action === 'read' || action === 'open';
}

/** 메서드 이름과 인수 수를 모두 고정한다. 경로·URL 실행이나 서비스 실체는 넘기지 않는다. */
export function bindWikirimIpc(ipc: IpcMain, window: BrowserWindow, rendererUrl: string, application: WikirimApplication): () => void {
  let disposed = false;
  const commands: Record<string, { count: number; run: (args: unknown[]) => Promise<unknown> }> = {
    relay:{count:4,run:a=>application.relay(record(a[0]),string(a[1],36),a[2]===''?'':string(a[2],96),string(a[3],100))},
    personalSettings:{count:3,run:a=>application.personalSettings(record(a[0]),string(a[1],12),a[2]===''?'':string(a[2],512))},
    sharedChat: {count:2,run: a=>application.sharedChat(record(a[0]),record(a[1]))},
    checkUpdates: { count: 0, run: async () => {
      const { Menu } = await import('electron');
      const item = Menu.getApplicationMenu()?.getMenuItemById('check-updates');
      if (!item) throw new Error();
      item.click();
    } },
    sharedLink: {count:5,run:a=>application.sharedLink(record(a[0]),string(a[1],16),string(a[2],128),Number(a[3]),a[4]===''?'':string(a[4],240))},
    getState: { count: 0, run: () => application.getState() },
    copyMcpCommand: { count: 1, run: (a) => { if (a[0] !== 'codex' && a[0] !== 'claude') throw new Error(); return application.copyMcpCommand(a[0]); } },
    readMessage: { count: 1, run: (a) => application.readMessage(string(a[0], 128)) },
    connectWiki: { count: 1, run: (a) => application.connectWiki(string(a[0], 2048)) },
    selectWorld: { count: 2, run: (a) => application.selectWorld(string(a[0], 128), string(a[1], 128)) },
    newConversation: { count: 1, run: (a) => application.newConversation(string(a[0], 128)) },
    selectConversation: { count: 1, run: (a) => application.selectConversation(string(a[0], 128)) },
    selectModel: { count: 1, run: (a) => application.selectModel(string(a[0], 256)) },
    selectEffort: { count: 1, run: (a) => application.selectEffort(a[0] === '' ? '' : string(a[0], 64)) },
    answerPrompt: { count: 2, run: (a) => application.answerPrompt(string(a[0], 128), readAnswer(a[1])) },
    selectMap: { count: 1, run: (a) => {
      if (!Array.isArray(a[0])) throw new Error();
      return application.selectMap(a[0].map((id) => string(id, 128)));
    } },
    remember: { count: 1, run: (a) => {
      const input = record(a[0]);
      return application.remember({ messageId: string(input.messageId, 128), kind: string(input.kind, 30) as Parameters<WikirimBridge['remember']>[0]['kind'],
        text: string(input.text, 4000), ...(input.replacesId ? { replacesId: string(input.replacesId, 128) } : {}) });
    } },
    startDraft: { count: 1, run: (a) => application.startDraft(a[0] == null ? undefined : string(a[0], 128)) },
    editTarget: { count: 2, run: (a) => application.editTarget(a[0] == null ? null : string(a[0], 128), a[1] == null ? undefined : string(a[1], 2 * 1024 * 1024)) },
    propose: { count: 1, run: (a) => application.propose(readDraft(a[0])) },
    approve: { count: 1, run: (a) => application.approve(readComparison(a[0])) },
    openEvidence: { count: 3, run: (a) => {
      if (!Number.isSafeInteger(a[1]) || typeof a[2] !== 'boolean') throw new Error();
      return application.openEvidence(string(a[0], 128), Number(a[1]), a[2]);
    } },
  };
  const empty: readonly (keyof WikirimApplication)[] = ['toggleConversationLink', 'cancelWiki', 'disconnectWiki', 'refreshWikis', 'loginAi', 'cancelAi', 'logoutAi',
    'synchronize', 'pauseSync', 'confirmWeb', 'checkChange', 'revise', 'discard', 'openPreview', 'openResult'];
  for (const name of empty) commands[name] = { count: 0, run: () => (application[name] as () => Promise<void>).call(application) };
  function trusted(event: IpcMainInvokeEvent): boolean {
    return !disposed && !window.isDestroyed() && event.sender === window.webContents &&
      event.senderFrame === window.webContents.mainFrame && event.senderFrame.url === rendererUrl;
  }
  ipc.handle('wikirim:command', async (event, name: unknown, args: unknown) => {
    try {
      if (!trusted(event) || typeof name !== 'string' || !Object.hasOwn(commands, name) || !Array.isArray(args)) throw new Error();
      const command = commands[name]!;
      if (args.length !== command.count) throw new Error();
      const result = isBackgroundCommand(name, args)
        ? await command.run(args)
        : await application.withActivity(() => command.run(args));
      if (!trusted(event)) throw new Error();
      return result;
    } catch (error) {
      if (trusted(event)) await application.reportFailure(error);
      throw new Error('요청을 완료하지 못했습니다. 화면의 연결 상태와 안내를 확인하세요.');
    }
  });
  const unsubscribe = application.onState((state) => {
    if (!disposed && !window.isDestroyed() && window.webContents.getURL() === rendererUrl) window.webContents.send('wikirim:state', state);
  });
  function dispose(): void { if (disposed) return; disposed = true; unsubscribe(); ipc.removeHandler('wikirim:command'); }
  window.once('closed', dispose);
  return dispose;
}
function readAnswer(value: unknown): AiPromptAnswer {
  const input = record(value);
  if ('response' in input) return { response: JSON.parse(JSON.stringify(record(input.response))) as JsonObject };
  if ('decision' in input) {
    if (input.decision !== 'allow' && input.decision !== 'allow-for-session' && input.decision !== 'deny') throw new Error();
    return { decision: input.decision };
  }
  return { answers: Object.fromEntries(Object.entries(record(input.answers)).map(([id, values]) => {
    if (!Array.isArray(values)) throw new Error();
    return [string(id, 128), values.map((entry) => string(entry))];
  })) };
}
function readDraft(value: unknown): Draft {
  const input = record(value);
  if (typeof input.body !== 'string' || input.body.length > 2 * 1024 * 1024 || ![1, 2, 3].includes(Number(input.syntaxVersion))) throw new Error();
  return { documentId: input.documentId == null ? null : string(input.documentId, 128),
    baseRevisionId: input.baseRevisionId == null ? null : string(input.baseRevisionId, 128),
    title: string(input.title, 120), body: input.body, syntaxVersion: Number(input.syntaxVersion) };
}
function readComparison(value: unknown): Comparison {
  const input = record(value); const before = record(input.before); const after = record(input.after);
  if (typeof before.body !== 'string' || typeof after.body !== 'string' || !Array.isArray(input.validation)) throw new Error();
  return { id: string(input.id, 128), contentHash: string(input.contentHash, 128), baseRevisionId: string(input.baseRevisionId, 128),
    before: { title: string(before.title, 120), body: before.body }, after: { title: string(after.title, 120), body: after.body },
    validation: input.validation.map((entry) => string(entry, 65_536)), canonImpact: string(input.canonImpact, 4000) };
}
