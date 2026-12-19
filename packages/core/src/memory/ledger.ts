import type { DatabaseSync } from 'node:sqlite';
import type { ConversationScope, SourceReference } from '../contracts/common.js';
import type { MemoryEvent, Message } from '../contracts/memory.js';
import { conversationKey, sourceKey, sourceScopeKey } from '../storage/keys.js';

function validateRecord(record: Message | MemoryEvent): void {
  if (typeof record.id !== 'string' || !record.id.length || typeof record.text !== 'string'
    || typeof record.createdAt !== 'string' || !Number.isFinite(Date.parse(record.createdAt))) {
    throw new Error('장부 항목의 식별자, 본문, 시각을 확인하세요.');
  }
}

export class MemoryLedger {
  constructor(private readonly database: DatabaseSync) {}

  appendMessage(message: Message): void {
    validateRecord(message);
    if (!['user', 'assistant'].includes(message.role)) throw new Error('지원하지 않는 발화자입니다.');
    for (const evidence of message.evidence) this.validateSource(message.scope, evidence.source);
    this.database.prepare('INSERT INTO messages(scope, id, payload) VALUES (?, ?, ?)')
      .run(conversationKey(message.scope), message.id, JSON.stringify(message));
  }

  listMessages(scope: ConversationScope, limit: number): Message[] {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('메시지 수는 0 이상의 정수여야 합니다.');
    const rows = this.database.prepare(`SELECT payload FROM (
      SELECT sequence, payload FROM messages WHERE scope = ? ORDER BY sequence DESC LIMIT ?
    ) ORDER BY sequence`).all(conversationKey(scope), limit);
    return rows.map((row) => JSON.parse(String(row.payload)) as Message);
  }

  appendEvent(event: MemoryEvent): void {
    validateRecord(event);
    this.validateEvent(event);
    this.database.prepare('INSERT INTO memory_events(scope, id, replaces_id, payload) VALUES (?, ?, ?, ?)')
      .run(conversationKey(event.scope), event.id, event.replacesId ?? null, JSON.stringify(event));
  }

  private validateEvent(event: MemoryEvent): void {
    if (event.origin === 'external-mcp' && event.status === 'confirmed') throw new Error('외부 MCP 기억은 확정할 수 없습니다.');
    if (!['decision', 'open-setting', 'preference', 'question', 'play-assumption'].includes(event.kind)
      || !['confirmed', 'unresolved', 'retracted'].includes(event.status)) {
      throw new Error('지원하지 않는 기억 종류 또는 상태입니다.');
    }
    const scope = conversationKey(event.scope);
    const row = this.database.prepare('SELECT payload FROM messages WHERE scope = ? AND id = ?')
      .get(scope, event.sourceMessageId);
    if (!row) throw new Error('같은 대화 범위의 원본 메시지가 필요합니다.');
    const message = JSON.parse(String(row.payload)) as Message;
    if (event.status === 'confirmed' && (message.role !== 'user' || event.kind === 'play-assumption')) {
      throw new Error('AI 제안과 설정놀이 가정은 확인된 기억이 될 수 없습니다.');
    }
    for (const source of event.sources) this.validateSource(event.scope, source);
    if (event.replacesId !== undefined && !this.database.prepare('SELECT 1 FROM memory_events WHERE scope = ? AND id = ?')
      .get(scope, event.replacesId)) throw new Error('같은 대화 범위의 대체할 기억이 필요합니다.');
  }

  private validateSource(scope: ConversationScope, source: SourceReference): void {
    sourceKey(source);
    if (sourceScopeKey(source.scope) !== sourceScopeKey(scope.source)) {
      throw new Error('다른 자료 범위의 근거를 사용할 수 없습니다.');
    }
  }

  listEvents(scope: ConversationScope): MemoryEvent[] {
    return this.database.prepare('SELECT payload FROM memory_events WHERE scope = ? ORDER BY sequence')
      .all(conversationKey(scope)).map((row) => JSON.parse(String(row.payload)) as MemoryEvent);
  }

  getCurrent(scope: ConversationScope): MemoryEvent[] {
    const events = this.listEvents(scope);
    const replaced = new Set(events.flatMap((event) => event.replacesId === undefined ? [] : [event.replacesId]));
    const invalidSources = new Set(this.database.prepare('SELECT source FROM invalid_sources').all()
      .map((row) => String(row.source)));
    const invalidEvents = new Set<string>();
    for (const event of events) {
      const row = this.database.prepare('SELECT payload FROM messages WHERE scope = ? AND id = ?')
        .get(conversationKey(scope), event.sourceMessageId);
      const message = JSON.parse(String(row?.payload)) as Message;
      const sources = [...event.sources, ...message.evidence.map((evidence) => evidence.source)];
      if (sources.some((source) => invalidSources.has(sourceKey(source)))
        || (event.replacesId !== undefined && invalidEvents.has(event.replacesId))) invalidEvents.add(event.id);
    }
    return events.filter((event) => !replaced.has(event.id) && !invalidEvents.has(event.id) && event.status !== 'retracted');
  }

  invalidateSource(source: SourceReference): void {
    this.database.prepare('INSERT OR IGNORE INTO invalid_sources(source) VALUES (?)').run(sourceKey(source));
  }
}
