import { createElement as h, useEffect, useState } from 'react';
import type { ChangeEvent } from 'react';
import type { MemoryEvent, Message } from '@companion/core';
import type { Draft } from '../features/contracts.js';
import type { ScreenProps } from './settings.js';

export function DraftEditor({ draft, state, bridge, run, busy }: ScreenProps & { draft: Draft }) {
  const [title, setTitle] = useState(draft.title);
  const [body, setBody] = useState(draft.body);
  const [syntaxVersion, setSyntax] = useState(draft.syntaxVersion);
  return h('section', { className: 'card', 'aria-label': '일반 모드 초안' }, h('p', { className: 'eyebrow' }, '일반 모드 초안'), h('h1', null, '변경안 작성'),
    h('p', { className: 'muted' }, '대상과 내용을 확인하세요. 변경안을 만든 뒤 비교와 별도 승인을 거쳐 등록합니다.'),
    h('label', null, '대상 문서', h('select', { 'aria-label': '대상 문서', value: draft.documentId ?? '', disabled: busy,
      onChange: (event: ChangeEvent<HTMLSelectElement>) => { const id = event.currentTarget.value; void run(() => bridge.editTarget(id || null, body || undefined)); } },
      h('option', { value: '' }, '새 문서'), ...state.documents.map((doc) => h('option', { key: doc.id, value: doc.id }, doc.title)))),
    h('p', null, `기준 판: ${draft.baseRevisionId ?? '새 문서'}`),
    h('form', { onSubmit: (event) => { event.preventDefault(); void run(() => bridge.propose({ ...draft, title, body, syntaxVersion })); } },
      h('label', null, '제목', h('input', { 'aria-label': '제목', required: true, maxLength: 120, value: title, onChange: (event) => setTitle(event.currentTarget.value) })),
      h('label', null, '문법 버전', h('select', { 'aria-label': '문법 버전', value: syntaxVersion, onChange: (event: ChangeEvent<HTMLSelectElement>) => setSyntax(Number(event.currentTarget.value)) },
        ...[1, 2, 3].map((version) => h('option', { key: version, value: version }, String(version))))),
      h('label', null, '본문', h('textarea', { 'aria-label': '본문', className: 'draft-body', value: body, onChange: (event: ChangeEvent<HTMLTextAreaElement>) => setBody(event.currentTarget.value) })),
      h('button', { type: 'submit', disabled: busy || !title.trim() || state.wikiStatus !== 'connected' }, '검사하고 변경안 만들기')));
}

export function MessageActions({ state, messages, bridge, run }: Omit<ScreenProps, 'busy'> & { messages: readonly Message[] }) {
  const [selected, setSelected] = useState('');
  const [kind, setKind] = useState<MemoryEvent['kind']>('decision');
  const [text, setText] = useState('');
  const [replacesId, setReplaces] = useState('');
  const message = messages.find((item) => item.id === selected);
  useEffect(() => { setSelected(''); setText(''); setReplaces(''); }, [state.scope?.conversationId]);
  if (!state.scope) return null;
  return h('details', { className: 'card message-actions' }, h('summary', null, '발화와 근거 작업'),
    h('label', null, '발화 선택', h('select', { 'aria-label': '발화 선택', value: selected, onChange: (event: ChangeEvent<HTMLSelectElement>) => {
      const id = event.currentTarget.value; setSelected(id); setText(messages.find((item) => item.id === id)?.text ?? '');
    } }, h('option', { value: '' }, '발화를 선택하세요'), ...messages.map((item) => h('option', { key: item.id, value: item.id }, `${item.role === 'user' ? '나' : 'AI'}: ${item.text.slice(0, 60)}`)))),
    message && h('div', null,
      state.scope.modeId === 'play' && h('button', { disabled: state.responding, onClick: () => void run(() => bridge.startDraft(message.id)) }, '변경안으로 보내기'),
      h('label', null, '기억 종류', h('select', { 'aria-label': '기억 종류', value: state.scope.modeId === 'play' ? 'play-assumption' : kind,
        disabled: state.scope.modeId === 'play', onChange: (event: ChangeEvent<HTMLSelectElement>) => setKind(event.currentTarget.value as MemoryEvent['kind']) },
        ...Object.entries({ decision: '결정', 'open-setting': '미결 설정', preference: '취향', question: '남은 질문', 'play-assumption': '놀이 가정' }).map(([value, label]) => h('option', { key: value, value }, label)))),
      h('label', null, '기억 내용', h('textarea', { 'aria-label': '기억 내용', value: text, maxLength: 4000, onChange: (event: ChangeEvent<HTMLTextAreaElement>) => setText(event.currentTarget.value) })),
      h('label', null, '정정할 기억', h('select', { 'aria-label': '정정할 기억', value: replacesId, onChange: (event: ChangeEvent<HTMLSelectElement>) => setReplaces(event.currentTarget.value) },
        h('option', { value: '' }, '새 기억'), ...state.memories.map((event) => h('option', { key: event.id, value: event.id }, event.text.slice(0, 60))))),
      h('button', { disabled: !text.trim() || state.responding, onClick: () => void run(async () => {
        await bridge.remember({ messageId: message.id, kind, text, ...(replacesId ? { replacesId } : {}) });
        setSelected(''); setText(''); setReplaces('');
      }) }, '기억으로 저장'),
      message.evidence.length > 0 && h('p', { className: 'muted' }, '인용한 판과 현재 웹 문서의 내용은 다를 수 있습니다.'),
      ...message.evidence.map((evidence, index) => h('section', { key: index }, h('h3', null, evidence.title),
        h('p', null, `조회 위키 ${evidence.source.scope.viewId}, 인용 판 ${evidence.source.revisionId}`),
        h('button', { disabled: state.responding, onClick: () => void run(() => bridge.openEvidence(message.id, index, true)) }, '인용한 판 열기'),
        h('button', { disabled: state.responding, onClick: () => void run(() => bridge.openEvidence(message.id, index, false)) }, '현재 웹 문서 열기')))));
}
