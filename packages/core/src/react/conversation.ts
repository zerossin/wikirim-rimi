import { createElement as h, useEffect, useId, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import type { Message } from '../contracts/memory.js';
import type { CompanionViewProps } from './types.js';
import { scopeKey } from './scope.js';

/** 범위가 바뀌면 입력과 진행 상태까지 새로 만든다. */
export function CompanionView(props: CompanionViewProps) {
  return h(Conversation, { ...props, key: scopeKey(props.context.scope) });
}

function Conversation({ app, bridge, context, responding = false }: CompanionViewProps) {
  // 부모의 범위 키가 바뀔 때만 재마운트하므로 같은 값의 새 객체는 구독을 다시 만들지 않는다.
  const [scope] = useState(context.scope);
  const live = useRef(new Map<string, Message>()).current;
  const inputId = useId();
  const [messages, setMessages] = useState<readonly Message[]>([]);
  const [draft, setDraft] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!scope) { setLoading(false); return; }
    let active = true;
    setLoading(true);
    setError('');
    const unsubscribe = bridge.onMessage((message) => {
      if (!active || scopeKey(message.scope) !== scopeKey(scope)) return;
      live.set(message.id, message);
      setMessages((previous) => mergeMessages(previous, [message]));
    });
    void bridge.listMessages(scope, 100).then((history) => {
      if (active) setMessages(mergeMessages(history.filter((m) => scopeKey(m.scope) === scopeKey(scope)), [...live.values()]));
    }).catch(() => { if (active) setError('대화를 불러오지 못했습니다.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; unsubscribe(); };
  }, [bridge, scope, attempt, live]);

  async function send() {
    if (!scope || sending.current || responding || !draft.trim()) return;
    sending.current = true;
    const text = draft;
    setBusy(true);
    setError('');
    try { await bridge.sendMessage({ scope, text }); setDraft(''); }
    catch { setError('전송하지 못했습니다. 입력한 내용은 남아 있습니다.'); }
    finally { sending.current = false; setBusy(false); }
  }
  async function interrupt() {
    if (!scope) return;
    try { await bridge.interrupt(scope); }
    catch { setError('중단하지 못했습니다. 다시 시도하세요.'); }
  }
  const mode = app.modes.find((item) => item.id === scope?.modeId);
  return h('section', { className: 'companion', 'aria-label': '대화' },
    h('header', null, h('h1', null, app.name), h('p', null, mode?.name ?? '대화')),
    !scope && h('p', { role: 'status' }, '세계관과 대화를 선택하세요.'),
    loading && h('p', { role: 'status' }, '대화를 불러오는 중…'),
    error && h('div', { role: 'alert' }, error, h('button', { onClick: () => setAttempt((n) => n + 1) }, '다시 불러오기')),
    !loading && scope && messages.length === 0 && h('p', null, '아직 대화가 없습니다.'),
    h('ol', { className: 'companion-messages', 'aria-label': '대화 기록', 'aria-live': 'polite' },
      messages.map((message) => h('li', { key: message.id },
        h('strong', null, message.role === 'user' ? '나' : 'AI'), h('p', { className: 'companion-text' }, message.text),
        message.role === 'assistant' && message.evidence.length === 0 && h('p', null, '연결된 문서 근거가 없습니다.'),
        message.evidence.map((evidence, index) => h('details', { key: index },
          h('summary', null, evidence.title), h('p', { className: 'companion-text' }, evidence.excerpt),
          h('dl', null, ...Object.entries({ '조회 위키': evidence.source.sourceViewId, '인용 판': evidence.source.revisionId,
            '동기화 시각': koreanTime(evidence.syncedAt) }).flatMap(([label, value]) => [h('dt', { key: label }, label), h('dd', { key: value + label }, value)]))))))),
    responding && h('p', { role: 'status' }, '응답을 받는 중…'),
    h('form', { onSubmit: (event) => { event.preventDefault(); void send(); } },
      h('label', { htmlFor: inputId }, '메시지'), h('textarea', { id: inputId, value: draft, disabled: !scope || busy,
        onChange: (event: ChangeEvent<HTMLTextAreaElement>) => setDraft(event.target.value) }),
      h('button', { type: 'submit', disabled: !scope || loading || busy || responding || !draft.trim() }, '보내기'),
      h('button', { type: 'button', disabled: !scope || (!busy && !responding), onClick: () => void interrupt() }, '중단')));
}

function mergeMessages(history: readonly Message[], live: readonly Message[]): readonly Message[] {
  return [...new Map([...history, ...live].map((message) => [message.id, message])).values()];
}

function koreanTime(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '시각 확인 불가';
  return `${date.toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })} KST`;
}
