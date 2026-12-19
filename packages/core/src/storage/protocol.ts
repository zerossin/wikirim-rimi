import type { ConversationScope, SourceReference } from '../contracts/common.js';
import type { MemoryEvent, Message } from '../contracts/memory.js';

export type Command =
  | { method: 'appendMessage'; value: Message }
  | { method: 'listMessages'; scope: ConversationScope; limit: number }
  | { method: 'appendEvent'; value: MemoryEvent }
  | { method: 'listEvents' | 'getCurrent'; scope: ConversationScope }
  | { method: 'invalidateSource'; value: SourceReference }
  | { method: 'close' };

export type Request = Command & { id: number };
export interface Response {
  id: number;
  value?: readonly Message[] | readonly MemoryEvent[];
  error?: string;
}
