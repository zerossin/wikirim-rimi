import { createElement as h, useRef, useState } from 'react';

/** 서버가 확정한 변경안 그대로 표시하고 승인 콜백에 전달한다. */
export interface Comparison {
  readonly id: string;
  readonly contentHash: string;
  readonly baseRevisionId: string;
  readonly before: { readonly title: string; readonly body: string };
  readonly after: { readonly title: string; readonly body: string };
  readonly validation: readonly string[];
  readonly canonImpact: string;
}
export type ApplyResult =
  | { readonly status: 'applied'; readonly revisionId: string; readonly canonResult: string }
  | { readonly status: 'conflict' | 'forbidden' | 'unknown' };
export interface ComparisonViewProps {
  readonly comparison: Comparison;
  readonly onApprove: (comparison: Comparison) => Promise<ApplyResult>;
  readonly onRevise: (comparison: Comparison) => void;
  readonly onDiscard: (comparison: Comparison) => void;
}

export function ComparisonView(props: ComparisonViewProps) {
  const item = props.comparison;
  return h(ComparisonPanel, { ...props, key: JSON.stringify([item.id, item.contentHash, item.baseRevisionId]) });
}

function ComparisonPanel({ comparison, onApprove, onRevise, onDiscard }: ComparisonViewProps) {
  const locked = useRef(false);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<ApplyResult | null>(null);
  async function approve() {
    if (locked.current) return;
    locked.current = true;
    setPending(true);
    try { setResult(await onApprove(comparison)); }
    catch { setResult({ status: 'unknown' }); }
    finally { setPending(false); }
  }
  return h('section', { className: 'companion', 'aria-label': '변경안 비교' },
    h('h2', null, '변경안 비교'), h('p', null, `기준 판: ${comparison.baseRevisionId}`),
    h('div', { className: 'companion-compare' },
      ...(['before', 'after'] as const).map((side) => h('section', { key: side, 'aria-label': side === 'before' ? '변경 전' : '변경 후' },
        h('h3', null, side === 'before' ? '변경 전' : '변경 후'), h('h4', null, comparison[side].title),
        h('pre', null, comparison[side].body)))),
    h('h3', null, '검증 결과'), h('ul', null, comparison.validation.map((text, index) => h('li', { key: index }, text))),
    h('h3', null, '정사 처리 영향'), h('p', null, comparison.canonImpact),
    pending && h('p', { role: 'status' }, '등록 결과를 확인하는 중…'),
    result && h('p', { role: 'status' }, resultText(result)),
    h('div', { className: 'companion-actions' },
      h('button', { disabled: pending || result !== null, onClick: () => void approve() }, '승인하고 등록'),
      h('button', { disabled: pending || result !== null, onClick: () => onRevise(comparison) }, '다시 수정'),
      h('button', { disabled: pending || result !== null, onClick: () => onDiscard(comparison) }, '거절')));
}

function resultText(result: ApplyResult): string {
  if (result.status === 'applied') return `등록 완료. 판: ${result.revisionId}. ${result.canonResult}`;
  return { conflict: '기준 판이 바뀌었습니다. 새 변경안에서 다시 비교하세요.', forbidden: '등록 권한이 없습니다.',
    unknown: '등록 결과를 확인할 수 없습니다. 등록 내역을 확인한 뒤 새 변경안을 여세요.' }[result.status];
}
