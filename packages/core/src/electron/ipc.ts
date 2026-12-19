import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron';
import type { ConversationScope } from '../contracts/common.js';
import type { CompanionBridge } from './bridge.js';
import { authOf, messageOf, record, sameScope, scopeOf, text } from './validation.js';

/** main이 현재 계정·세계관·모드 권한으로 판정한다. 화면이 보낸 식별자를 신뢰하지 않는다. */
export interface CompanionServices extends CompanionBridge {
  isScopeAllowed(scope: ConversationScope): boolean;
}

const channels = ['companion:auth', 'companion:list', 'companion:send', 'companion:interrupt'] as const;

/** 창별 전용 세션에서 한 번 등록한다. 닫힐 때 핸들러와 이벤트 구독을 회수한다. */
export function bindCompanionIpc(ipc: IpcMain, window: BrowserWindow, rendererUrl: string, services: CompanionServices): () => void {
  let disposed = false;
  function trusted(event: IpcMainInvokeEvent): boolean {
    return !disposed && !window.isDestroyed() && event.sender === window.webContents &&
      event.senderFrame === window.webContents.mainFrame && event.senderFrame.url === rendererUrl;
  }
  function allowed(value: unknown): ConversationScope {
    const scope = scopeOf(value);
    if (!services.isScopeAllowed(scope)) throw new Error('접근할 수 없는 범위입니다.');
    return scope;
  }
  const handlers = [
    async (args: unknown[]) => {
      if (args.length) throw new Error('잘못된 입력입니다.');
      return authOf(await services.getAuthState());
    },
    async (args: unknown[]) => {
      if (args.length !== 2 || !Number.isInteger(args[1]) || Number(args[1]) < 1 || Number(args[1]) > 200) throw new Error('잘못된 입력입니다.');
      const scope = allowed(args[0]);
      const messages = await services.listMessages(scope, Number(args[1]));
      if (messages.length > Number(args[1])) throw new Error('잘못된 응답입니다.');
      allowed(scope);
      return messages.map((message) => {
        if (!sameScope(message.scope, scope)) throw new Error('잘못된 응답입니다.');
        return messageOf(message);
      });
    },
    async (args: unknown[]) => {
      if (args.length !== 1) throw new Error('잘못된 입력입니다.');
      const input = record(args[0]);
      await services.sendMessage({ scope: allowed(input.scope), text: text(input.text, 32_768) });
    },
    async (args: unknown[]) => {
      if (args.length !== 1) throw new Error('잘못된 입력입니다.');
      await services.interrupt(allowed(args[0]));
    },
  ];
  // 등록 실패가 기존 창의 핸들러를 지우지 않도록 성공한 것만 되돌린다.
  const registered: string[] = [];
  let unsubscribe = () => {};
  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const channel of registered) ipc.removeHandler(channel);
    unsubscribe();
  }
  try {
    channels.forEach((channel, index) => {
      ipc.handle(channel, async (event, ...args: unknown[]) => {
        try {
          if (!trusted(event)) throw new Error('허용하지 않는 발신자입니다.');
          const result = await handlers[index]!(args);
          if (!trusted(event)) throw new Error('창이 변경되었습니다.');
          return result;
        } catch {
          // Electron은 Error.message를 화면으로 보낸다. 원본 오류·토큰·경로는 넘기지 않는다.
          throw new Error('요청을 처리할 수 없습니다.');
        }
      });
      registered.push(channel);
    });
    unsubscribe = services.onMessage((message) => {
      if (disposed || window.isDestroyed() || window.webContents.getURL() !== rendererUrl) return;
      try {
        const safe = messageOf(message);
        if (services.isScopeAllowed(safe.scope)) window.webContents.send('companion:message', safe);
      } catch { /* 잘못된 서비스 이벤트는 화면에 전달하지 않는다. */ }
    });
  } catch (error) {
    dispose();
    throw error;
  }
  window.once('closed', dispose);
  return dispose;
}
