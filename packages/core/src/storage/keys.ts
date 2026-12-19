import type { ConversationScope, SourceReference, SourceScope } from '../contracts/common.js';

function fields(values: readonly string[]): string {
  if (values.some((value) => typeof value !== 'string' || !value.length)) {
    throw new Error('범위와 식별자는 빈 문자열일 수 없습니다.');
  }
  return JSON.stringify(values);
}

export function sourceScopeKey(scope: SourceScope): string {
  return fields([scope.serverId, scope.accountId, scope.rootId, scope.viewId]);
}

export function conversationKey(scope: ConversationScope): string {
  return fields([sourceScopeKey(scope.source), scope.conversationId, scope.modeId, scope.branchId]);
}

export function sourceKey(source: SourceReference): string {
  return fields([sourceScopeKey(source.scope), source.documentId, source.revisionId, source.sourceViewId, source.version]);
}
