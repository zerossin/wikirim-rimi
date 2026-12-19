import { createElement as h, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { AiPrompt, AiPromptAnswer, AiQuestion } from '../contracts/provider.js';
import { FormCard } from './prompt-form.js';

export interface PromptCardsProps {
  readonly prompts: readonly AiPrompt[];
  readonly onAnswer: (id: string, answer: AiPromptAnswer) => Promise<void> | void;
}

type Decision = Exclude<AiPrompt, { kind: 'question' | 'form' | 'provider-request' }>;
type Question = Extract<AiPrompt, { kind: 'question' }>;
interface CardProps<T> { readonly prompt: T; readonly onAnswer: PromptCardsProps['onAnswer'] }

/** 제공자의 승인 요청을 사용자에게 묻는다. 답하기 전에는 실행되지 않고 중단하면 거절된다. */
export function PromptCards({ prompts, onAnswer }: PromptCardsProps) {
  const section = useRef<HTMLElement>(null);
  useEffect(() => { if (prompts.length) section.current?.scrollIntoView({ block: 'nearest' }); }, [prompts.length]);
  if (!prompts.length) return null;
  return h('section', { ref: section, className: 'companion companion-prompts', 'aria-label': 'AI의 요청', 'aria-live': 'polite' },
    prompts.map((prompt) => prompt.kind === 'form' || prompt.kind === 'provider-request'
      ? h(FormCard, { key: prompt.id, prompt, onAnswer }) : prompt.kind === 'question'
      ? h(QuestionCard, { key: prompt.id, prompt, onAnswer })
      : h(DecisionCard, { key: prompt.id, prompt, onAnswer })));
}

function useAnswer(id: string, onAnswer: PromptCardsProps['onAnswer']) {
  const [sending, setSending] = useState(false);
  return { sending, answer: async (value: AiPromptAnswer) => {
    setSending(true);
    try { await onAnswer(id, value); } finally { setSending(false); }
  } };
}

function DecisionCard({ prompt, onAnswer }: CardProps<Decision>) {
  const { sending, answer } = useAnswer(prompt.id, onAnswer);
  return h('article', { className: 'companion-prompt' }, ...decisionBody(prompt),
    h('div', { className: 'companion-actions' },
      h('button', { disabled: sending, onClick: () => void answer({ decision: 'allow' }) }, '허용'),
      'allowForSession' in prompt && prompt.allowForSession && h('button', { disabled: sending, onClick: () => void answer({ decision: 'allow-for-session' }) }, '이 대화에서 계속 허용'),
      h('button', { disabled: sending, onClick: () => void answer({ decision: 'deny' }) }, '거절')));
}

function decisionBody(prompt: Decision): ReactNode[] {
  if (prompt.kind === 'command') return [h('h2', { key: 'title' }, '명령 실행'), h('pre', { key: 'command' }, prompt.command || '실행할 명령을 확인할 수 없습니다.'),
    field('작업 폴더', prompt.cwd), field('네트워크', prompt.network), field('사유', prompt.reason), omission(prompt.omitted),
    h('p', { key: 'warning', className: 'companion-warning' }, '허용하면 이 PC에서 내 권한으로 실행됩니다. 위키 문서나 웹 내용이 유도한 요청일 수 있으니 확인하세요.')];
  if (prompt.kind === 'file-change') return [h('h2', { key: 'title' }, '파일 변경'), ...changeList(prompt), field('쓰기 허용 폴더', prompt.grantRoot), field('사유', prompt.reason), omission(prompt.omitted),
    h('p', { key: 'warning', className: 'companion-warning' }, '허용하면 이 PC의 파일이 바뀝니다.')];
  if (prompt.kind === 'permissions') return [h('h2', { key: 'title' }, '권한 요청'), h('pre', { key: 'permissions' }, prompt.permissions), field('작업 폴더', prompt.cwd), field('사유', prompt.reason)];
  return [h('h2', { key: 'title' }, '외부 앱 사용'), field('앱', prompt.server), h('p', { key: 'message', className: 'companion-text' }, prompt.message), field('주소', prompt.url)];
}

function changeList(prompt: Extract<AiPrompt, { kind: 'file-change' }>): ReactNode[] {
  if (!prompt.changes.length) return [h('p', { key: 'unknown' }, '변경 내용을 확인할 수 없습니다.')];
  return prompt.changes.map((change, index) => h('div', { key: index },
    h('p', null, h('strong', null, { add: '추가', delete: '삭제', update: '수정' }[change.kind]), ` ${change.path}${change.movePath ? ` → ${change.movePath}` : ''}`),
    change.diff && h('pre', null, change.diff)));
}

const field = (label: string, value: string | undefined): ReactNode => value ? h('p', { key: label }, h('strong', null, label), ` ${value}`) : null;
const omission = (omitted: boolean): ReactNode => omitted ? h('p', { key: 'omitted', role: 'status' }, '내용이 길어 일부만 표시했습니다.') : null;

function QuestionCard({ prompt, onAnswer }: CardProps<Question>) {
  const { sending, answer } = useAnswer(prompt.id, onAnswer);
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const set = (id: string, value: string) => setValues((old) => ({ ...old, [id]: value }));
  const filled = prompt.questions.filter((question) => values[question.id]);
  return h('article', { className: 'companion-prompt' }, h('h2', null, 'AI의 질문'),
    prompt.questions.map((question) => h(QuestionField, { key: question.id, question, value: values[question.id] ?? '', onChange: (value: string) => set(question.id, value) })),
    h('div', { className: 'companion-actions' },
      h('button', { disabled: sending || !filled.length, onClick: () => void answer({ answers: Object.fromEntries(filled.map((question) => [question.id, [values[question.id]!]])) }) }, '답하기'),
      h('button', { disabled: sending, onClick: () => void answer({ answers: {} }) }, '건너뛰기')));
}

function QuestionField({ question, value, onChange }: { readonly question: AiQuestion; readonly value: string; readonly onChange: (value: string) => void }) {
  const [typed, setTyped] = useState('');
  return h('fieldset', null, h('legend', null, question.header), h('p', { className: 'companion-text' }, question.question),
    question.options.map((option) => h('label', { key: option.label, className: 'companion-option' },
      h('input', { type: 'radio', name: question.id, checked: value === option.label, onChange: () => onChange(option.label) }),
      h('span', null, option.label, option.description && ` · ${option.description}`))),
    question.allowOther && h('label', { className: 'companion-option' }, h('span', null, question.options.length ? '직접 입력' : '답변'),
      h('input', { type: question.secret ? 'password' : 'text', autoComplete: 'off', value: typed, onChange: (event) => { setTyped(event.currentTarget.value); onChange(event.currentTarget.value); } })));
}
