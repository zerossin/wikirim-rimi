import { createElement as h } from 'react';
import type { ConversationScope } from '../contracts/common.js';
import type { MemoryEvent } from '../contracts/memory.js';
import { scopeKey } from './scope.js';

export interface MemoryViewProps {
  readonly scope: ConversationScope;
  readonly events: readonly MemoryEvent[];
  readonly loading?: boolean;
  readonly error?: string;
  readonly onOpenMessage: (id: string) => void;
}

const kinds = { decision: '결정', 'open-setting': '미결 설정', preference: '취향', question: '남은 질문', 'play-assumption': '놀이 가정' };
const statuses = { confirmed: '확정', unresolved: '미결', retracted: '철회' };

export function MemoryView({ scope, events, loading, error, onOpenMessage }: MemoryViewProps) {
  const visible = events.filter((event) => scopeKey(event.scope) === scopeKey(scope));
  return h('section', { className: 'companion', 'aria-label': '기억' }, h('h2', null, '대화 기억'),
    loading && h('p', { role: 'status' }, '기억을 불러오는 중…'),
    error && h('p', { role: 'alert' }, error),
    !loading && !error && visible.length === 0 && h('p', null, '저장된 기억이 없습니다.'),
    h('ul', null, visible.map((event) => h('li', { key: event.id },
      h('strong', null, `${kinds[event.kind]} · ${statuses[event.status]}`), h('p', { className: 'companion-text' }, event.text),
      event.replacesId && h('p', null, `정정한 기억: ${event.replacesId}`),
      h('button', { onClick: () => onOpenMessage(event.sourceMessageId) }, '원래 발화 보기')))));
}
