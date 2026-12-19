import type { ConversationScope, Evidence, SourceReference } from '../contracts/common.js';
import type { Message } from '../contracts/memory.js';
import type { AuthState } from '../contracts/provider.js';

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('잘못된 입력입니다.');
  return value as Record<string, unknown>;
}

export function text(value: unknown, max = 256): string {
  if (typeof value !== 'string' || !value.length || value.length > max) throw new Error('잘못된 입력입니다.');
  return value;
}

export function scopeOf(value: unknown): ConversationScope {
  const scope = record(value);
  const source = record(scope.source);
  return {
    source: { serverId: text(source.serverId), accountId: text(source.accountId), rootId: text(source.rootId), viewId: text(source.viewId) },
    conversationId: text(scope.conversationId), modeId: text(scope.modeId), branchId: text(scope.branchId),
  };
}

export function sameScope(left: ConversationScope, right: ConversationScope): boolean {
  return JSON.stringify(scopeOf(left)) === JSON.stringify(scopeOf(right));
}

export function authOf(value: AuthState): AuthState {
  switch (value.status) {
    case 'signed-out': return { status: value.status };
    case 'signing-in': return { status: value.status, loginId: text(value.loginId) };
    case 'signed-in': return { status: value.status, accountLabel: text(value.accountLabel) };
    case 'error': return { status: 'error', code: 'AUTH_ERROR', message: '연결 상태를 확인할 수 없습니다.' };
    default: throw new Error('잘못된 응답입니다.');
  }
}

function evidenceOf(value: Evidence): Evidence {
  const source: SourceReference = {
    scope: scopeOf({ source: value.source.scope, conversationId: '_', modeId: '_', branchId: '_' }).source,
    documentId: text(value.source.documentId), revisionId: text(value.source.revisionId),
    sourceViewId: text(value.source.sourceViewId), version: text(value.source.version),
  };
  // 링크는 표시용으로만 전달한다. 실행은 별도 허용 기능 없이는 제공하지 않는다.
  const url = value.url && /^https?:\/\//.test(value.url) ? text(value.url, 4096) : undefined;
  return { source, title: text(value.title, 4096), excerpt: stringContent(value.excerpt), syncedAt: text(value.syncedAt), ...(url ? { url } : {}) };
}

function stringContent(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2_097_152) throw new Error('잘못된 응답입니다.');
  return value;
}

/** 서비스 객체를 그대로 IPC로 직렬화하지 않고 공개 필드만 복사한다. */
export function messageOf(value: Message): Message {
  if (value.role !== 'user' && value.role !== 'assistant') throw new Error('잘못된 응답입니다.');
  if (!Array.isArray(value.evidence) || value.evidence.length > 100) throw new Error('잘못된 응답입니다.');
  return { id: text(value.id), scope: scopeOf(value.scope), role: value.role, text: stringContent(value.text),
    createdAt: text(value.createdAt), evidence: value.evidence.map(evidenceOf) };
}
