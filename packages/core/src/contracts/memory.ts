import type { ConversationScope, Evidence, SourceReference } from './common.js';

export interface Message {
  readonly origin?: 'external-mcp';
  readonly id: string;
  readonly scope: ConversationScope;
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly createdAt: string;
  readonly evidence: readonly Evidence[];
}

export interface MemoryEvent {
  readonly origin?: 'external-mcp';
  readonly id: string;
  readonly scope: ConversationScope;
  readonly kind: 'decision' | 'open-setting' | 'preference' | 'question' | 'play-assumption';
  readonly status: 'confirmed' | 'unresolved' | 'retracted';
  readonly text: string;
  readonly sourceMessageId: string;
  readonly sources: readonly SourceReference[];
  readonly replacesId?: string;
  readonly createdAt: string;
}

export interface MemoryStore {
  appendMessage(message: Message): Promise<void>;
  listMessages(scope: ConversationScope, limit: number): Promise<readonly Message[]>;
  appendEvent(event: MemoryEvent): Promise<void>;
  listEvents(scope: ConversationScope): Promise<readonly MemoryEvent[]>;
  getCurrent(scope: ConversationScope): Promise<readonly MemoryEvent[]>;
  invalidateSource(source: SourceReference): Promise<void>;
}
