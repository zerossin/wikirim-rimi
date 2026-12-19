import type { ConversationScope } from '../contracts/common.js';

export function scopeKey(scope: ConversationScope | null): string {
  if (!scope) return '';
  const { source } = scope;
  return JSON.stringify([source.serverId, source.accountId, source.rootId, source.viewId,
    scope.conversationId, scope.modeId, scope.branchId]);
}
