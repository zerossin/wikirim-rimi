import { AccountWorkspace } from './account.js';
import { createElement as h, useEffect, useRef, useState } from 'react';
import type { CompanionBridge } from '@companion/core/electron';
import { CompanionView, ComparisonView, MemoryView, PromptCards } from '@companion/core/react';
import type { Message } from '@companion/core';
import type { WikirimBridge, WikirimState } from '../features/contracts.js';
import { sameScope, sourceKey } from '../features/contracts.js';
import { wikirimModes } from '../prompts/world.js';
import { SharedChat } from './shared-chat.js';
import { Settings, WorldNavigation, needsConnection } from './settings.js';
import { DraftEditor, MessageActions } from './editing.js';
import type { ScreenProps } from './settings.js';

const presentation = { id: 'wikirim', name: '리미 데스크톱', modes: wikirimModes, screens: [] };
type Pane = 'conversation' | 'memory' | 'settings' | 'draft' | 'comparison';
const latestState = (old: WikirimState | null, next: WikirimState): WikirimState => !old || next.revision > old.revision ? next : old;

function accountConversation(state: WikirimState, local:boolean) {
  return state.shared && !!state.source && !local;
}

function navigationTabs(state:WikirimState, shared:boolean) {
  // 열린 변경안·초안은 다른 화면에 다녀와도 탭에서 다시 열 수 있어야 한다.
  const change: Pane | null = state.comparison ? 'comparison' : state.draft ? 'draft' : null;
  if (!state.legacyProvider && !state.source && !state.scope) return [['settings','설정']] as const;
  return [['conversation', '대화'], ...(shared ? [] : [['memory', '기억'] as const]), ...(change ? [[change, '변경안'] as const] : []), ['settings', '설정']] as const;
}

export function WikirimView({ bridge, companion }: { bridge: WikirimBridge; companion: CompanionBridge }) {
  const [state, setState] = useState<WikirimState | null>(null);
  const [error, setError] = useState('');
  const errorRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (error) errorRef.current?.scrollIntoView({ block: 'nearest' }); }, [error]);
  const [pane, setPane] = useState<Pane>('settings');
  const [local, setLocal] = useState(false);
  const [busy, setBusy] = useState(0);
  const [messages, setMessages] = useState<readonly Message[]>([]);
  const [original, setOriginal] = useState('');
  useEffect(() => {
    let active = true;
    const receive = (next: WikirimState) => { if (active) setState((old) => latestState(old, next)); };
    const unsubscribe = bridge.onState(receive);
    void bridge.getState().then(receive).catch(() => setError('앱 상태를 불러오지 못했습니다. 다시 불러오기를 누르세요.'));
    return () => { active = false; unsubscribe(); };
  }, [bridge]);
  const scope = state?.scope;
  const scopeKey = scope ? JSON.stringify([sourceKey(scope.source), scope.conversationId, scope.modeId, scope.branchId]) : '';
  useEffect(() => {
    const scope = state?.scope;
    let active = true; setMessages([]); setOriginal('');
    if (!scope) return;
    const live = new Map<string, Message>();
    const unsubscribe = companion.onMessage((message) => {
      if (!active || !sameScope(message.scope, scope)) return;
      live.set(message.id, message);
      setMessages((old) => [...new Map([...old, message].map((item) => [item.id, item])).values()]);
    });
    void companion.listMessages(scope, 200).then((history) => {
      if (active) setMessages([...new Map([...history, ...live.values()].map((message) => [message.id, message])).values()]);
    }).catch(() => { if (active) setError('발화 목록을 불러오지 못했습니다.'); });
    return () => { active = false; unsubscribe(); };
  }, [scopeKey, companion]);
  useEffect(() => { if (state?.comparison) setPane('comparison'); }, [state?.comparison?.id]);
  useEffect(() => { if (state?.draft) setPane('draft'); }, [state?.draft?.documentId, state?.draft?.baseRevisionId, state?.draft?.body]);
  // 승인 요청은 답할 때까지 응답을 멈추므로 다른 화면에 있어도 대화 화면으로 데려온다.
  useEffect(() => { if (state?.prompts.length) setPane('conversation'); }, [state?.prompts.length]);
  async function run(action: () => Promise<unknown>): Promise<void> {
    setBusy((n) => n + 1); setError('');
    try {
      await action();
      const next = await bridge.getState();
      setState((old) => latestState(old, next));
    } catch { setError('요청을 완료하지 못했습니다. 연결 상태와 안내를 확인한 뒤 다시 시도하세요.'); }
    finally { setBusy((n) => n - 1); }
  }
  if (!state) return h('main', { className: 'loading' }, h('h1', null, '리미 데스크톱'), h('p', { role: 'status' }, '앱을 여는 중…'),
    error && h('p', { role: 'alert' }, error), h('button', { onClick: () => void run(async () => setState(await bridge.getState())) }, '다시 불러오기'));
  if (needsConnection(state))
    return h('main',{className:'wikirim-app rimi-onboarding','aria-busy':busy>0||state.wikiStatus==='authorizing'},
      h(Settings,{state,bridge,run,busy:busy>0}),
      (error||state.notice) && h('p',{role:'alert',className:'error'},error||state.notice));
  if (state.shared && !state.legacyProvider && !state.draft && !state.comparison)
    return h(AccountWorkspace,{state,bridge,run,busy:busy>0,error});
  const shared = accountConversation(state, local);
  const current = state.wikis.find((wiki) => wiki.id === state.source?.viewId);
  const tabs = navigationTabs(state, shared);
  return h('div', { className: 'wikirim-app', 'aria-busy': busy > 0 || state.responding || state.syncing || state.wikiStatus === 'authorizing' || !!state.draft },
    h('header', { className: 'app-header' }, h('div', { className: 'brand' }, h('img', { src:'./rimi.png',alt:'',width:42,height:42 }),
      h('div', null, h('strong', null, '리미 데스크톱'), h('p', null, current?.title ?? '나의 세계관'))),
    h('nav', { 'aria-label': '화면' }, ...tabs.map(([key, label]) => h('button', {
      key, 'aria-current': pane === key ? 'page' : undefined, onClick: () => setPane(key),
    }, label)))),
    h('div', { className: 'app-layout' },
      h(WorldNavigation, { state, bridge, run, busy: busy > 0, onConversation: (device = true) => { setLocal(device); setPane('conversation'); } }),
      h('main', { className: 'app-main' },
        state.notice && h('p', { className: 'notice', role: 'status' }, state.notice),
        error && h('p', { ref: errorRef, className: 'error', role: 'alert' }, error),
        // 화면은 숨기기만 하고 내리지 않는다. 작성 중인 입력이 화면 전환으로 사라지지 않는다.
        h('div', { hidden: pane !== 'settings' }, h(Settings, { state, bridge, run, busy: busy > 0 })),
        shared && state.source && h('div', {hidden:pane!=='conversation'}, h(SharedChat, {key:sourceKey(state.source), source:state.source, bridge})),
        h('div', { hidden: pane !== 'conversation' || !!shared },
          state.scope?.modeId === 'play' && h('p', { className: 'play-banner' }, '설정놀이: 정사만 참고합니다. 이 가지의 가정은 위키에 자동 반영되지 않습니다.'),
          h(CompanionView, { app: presentation, bridge: companion, context: { scope: state.scope }, responding: state.responding }),
          h(PromptCards, { prompts: state.prompts, onAnswer: (id, answer) => run(() => bridge.answerPrompt(id, answer)) }),
          h(MessageActions, { state, messages, bridge, run }),
          state.scope && h('button', { onClick: () => void run(() => bridge.startDraft()), disabled: busy > 0 || state.responding }, '새 변경안 작성')),
        h('div', { hidden: pane !== 'memory' }, state.scope ? h('div', null,
          h(MemoryView, { scope: state.scope, events: state.memories, onOpenMessage: (id) => {
            void run(async () => {
              const message = await bridge.readMessage(id);
              setOriginal(message ? `${message.role === 'user' ? '나' : 'AI'}: ${message.text}` : '원래 발화를 찾을 수 없습니다.');
            });
          } }), original && h('section', { className: 'card', 'aria-label': '원래 발화' }, h('h3', null, '원래 발화'), h('p', { className: 'preserve' }, original)))
          : h('p', { className: 'card' }, '로컬 대화 목록에서 기억을 볼 대화를 선택하세요.')),
        h('div', { hidden: pane !== 'draft' }, state.draft ? h(DraftEditor, { key: JSON.stringify(state.draft), draft: state.draft, state, bridge, run, busy: busy > 0 })
          : h('p', { className: 'card' }, '열린 초안이 없습니다.')),
        h('div', { hidden: pane !== 'comparison' }, h(ChangePane, { state, bridge, run, busy: busy > 0 })))));
}

function ChangePane({ state, bridge, run, busy }: ScreenProps) {
  const item = state.comparison;
  if (!item) return h('p', { className: 'card' }, '열린 변경안이 없습니다.');
  return h('div', null,
    h('p', { className: 'card' }, `대상 위키: ${item.wikiId}, 문서: ${item.documentId ?? '새 문서'}`),
    h(ComparisonView, { comparison: item, onApprove: (comparison) => bridge.approve(comparison),
      onRevise: () => void run(() => bridge.revise()), onDiscard: () => void run(() => bridge.discard()) }),
    state.awaitingWeb && h('section', { className: 'card', 'aria-label': '웹 승인 확인' }, h('p', null, '웹에서 같은 변경안을 승인한 뒤 등록을 계속하세요.'),
      h('button', { onClick: () => void run(() => bridge.confirmWeb()), disabled: busy }, '웹 승인 후 등록 확인')),
    h('div', { className: 'card actions' }, h('button', { onClick: () => void run(() => bridge.openPreview()) }, '전체 미리보기'),
      h('button', { onClick: () => void run(() => bridge.checkChange()) }, '등록 상태 확인'),
      h('button', { onClick: () => void run(() => bridge.openResult()) }, '등록한 문서 열기')));
}
