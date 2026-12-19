import type { AuthState } from '../contracts/provider.js';
import type { Message } from '../contracts/memory.js';
import type { ConversationScope, Unsubscribe } from '../contracts/common.js';

/** preload의 최소 계약. 서비스 실체나 범용 IPC를 전달하지 않는다. */
export interface CompanionBridge {
  getAuthState(): Promise<AuthState>;
  listMessages(scope: ConversationScope, limit: number): Promise<readonly Message[]>;
  sendMessage(input: { readonly scope: ConversationScope; readonly text: string }): Promise<void>;
  interrupt(scope: ConversationScope): Promise<void>;
  onMessage(listener: (message: Message) => void): Unsubscribe;
}
