import { ChevronRight } from 'lucide-react';
import { createElement as h, useEffect, useState } from 'react';
import type { ChangeEvent } from 'react';
import type { WikirimBridge, WikirimState } from '../features/contracts.js';

export interface ScreenProps { state: WikirimState; bridge: WikirimBridge; run: (action: () => Promise<unknown>) => Promise<void>; busy: boolean }
const koreanTime = (value: number | undefined): string => value ? `${new Date(value).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })} KST` : '아직 없음';

export function Settings({ state, bridge, run, busy }: ScreenProps) {
  const [server, setServer] = useState(state.serverUrl || process.env.RIMI_PREVIEW_ORIGIN || 'https://wikirim.com');
  if (needsConnection(state)) return h(Welcome,{state,bridge,run,busy,server,setServer});
  return h(ConnectedSettings,{state,bridge,run,busy,server,setServer});
}
type SettingsPanel = ScreenProps & {server:string;setServer:(value:string)=>void};
export function needsConnection(state:WikirimState){
  return !state.legacyProvider && !state.conversations.length && state.wikiStatus !== 'connected';
}
function Welcome({state,bridge,run,busy,server,setServer}:SettingsPanel){
    const pending = state.wikiStatus === 'authorizing';
    return h('section', { className: 'rimi-start' },
      h('img', { src:'./rimi.png', width:96,height:96,alt:'' }),
      h('h1', null, '리미 데스크톱'),
      h('p', null, pending ? '브라우저에서 위키림 연결을 승인해 주세요.' : '위키림에 로그인하고 웹에서 나눈 대화를 이어가세요.'),
      h('button', { className:'connect', disabled:busy || !server, onClick:()=>void run(()=> pending ? bridge.cancelWiki() : bridge.connectWiki(server)) }, pending ? '연결 취소' : '위키림 연결'),
      !pending && h('details', {className:'rimi-more'},h('summary',null,'서버 주소',h(ChevronRight,{size:16})), h('input',{type:'url', 'aria-label':'서버 주소', value:server,onChange:(e)=>setServer(e.currentTarget.value)})));
  }
function ConnectedSettings({state,bridge,run,busy,server,setServer}:SettingsPanel){
  const efforts = state.models.find((model) => model.id === state.modelId)?.efforts ?? [];
  return h('section', { className: 'settings', 'aria-label': '연결 설정' }, h('div', { className: 'page-heading' },
    h('p', { className: 'eyebrow' }, '연결 설정'), h('h1', null, '세계관과 대화를 이어 보세요')),
    h('div', { className: 'connection-grid' },
      h('section', { className: 'card' }, h('h2', null, '위키림 연결'),
        h('p', null, { disconnected: '연결 안 됨', authorizing: '브라우저 승인 대기', connected: '연결됨' }[state.wikiStatus]),
        state.wikiStatus === 'connected' ? h('p',{className:'muted'}, server) : h('label', null, '서버 주소', h('input', { 'aria-label': '서버 주소', type: 'url', value: server, disabled: state.wikiStatus !== 'disconnected' || busy,
          onChange: (event) => setServer(event.currentTarget.value) })),
        !state.shared && h('p', { className: 'muted' }, '계정 대화는 위키림에 저장됩니다. 기존 기기 기록은 자동으로 업로드되지 않습니다.'),
        state.wikiStatus === 'disconnected' && h('button', { disabled: busy || !server, onClick: () => void run(() => bridge.connectWiki(server)) }, '위키림 연결'),
        state.wikiStatus === 'authorizing' && h('button', { onClick: () => void run(() => bridge.cancelWiki()) }, '연결 취소'),
        state.wikiStatus === 'connected' && h('div', null,
          h('button', { disabled: busy, onClick: () => void run(() => bridge.refreshWikis()) }, '위키 목록 새로고침'),
          h('button', { disabled: busy, onClick: () => void run(() => bridge.disconnectWiki()) }, '연결 해제'))),
      state.legacyProvider && h('section', { className: 'card' }, h('h2', null, 'ChatGPT 연결'),
        h('p', null, authLabel(state)),
        state.auth.status === 'error' && h('p', { role: 'alert' }, state.auth.message),
        state.loginCode && h('p', null, `로그인 코드: ${state.loginCode}`),
        state.auth.status === 'signing-in' ? h('button', { onClick: () => void run(() => bridge.cancelAi()) }, '로그인 취소')
          : h('button', { disabled: busy, onClick: () => void run(() => state.auth.status === 'signed-in' ? bridge.logoutAi() : bridge.loginAi()) }, state.auth.status === 'signed-in' ? 'ChatGPT 연결 해제' : 'ChatGPT 연결'),
        h('label', null, '대화 모델', h('select', { 'aria-label': '대화 모델', value: state.modelId, disabled: busy || state.models.length === 0,
          onChange: (event: ChangeEvent<HTMLSelectElement>) => { const id = event.currentTarget.value; void run(() => bridge.selectModel(id)); } },
          state.models.length === 0 && h('option', { value: '' }, '연결 후 선택'), ...state.models.map((model) => h('option', { key: model.id, value: model.id }, model.name)))),
        h('label', null, '추론 강도', h('select', { 'aria-label': '추론 강도', value: state.effort, disabled: busy || !efforts.length,
          onChange: (event: ChangeEvent<HTMLSelectElement>) => { const effort = event.currentTarget.value; void run(() => bridge.selectEffort(effort)); } },
          h('option', { value: '' }, '모델 기본값'), ...efforts.map((effort) => h('option', { key: effort, value: effort }, effort)))),
        h('p', { className: 'muted' }, 'AI가 웹 검색을 쓰면 비공개 문서 내용이 검색어로 나갈 수 있습니다.'))),
    h('details', { className: 'card rimi-more' }, h('summary', null, '외부 앱에 위키 연결',h(ChevronRight,{size:18})),
      h('p', { className: 'muted' }, '문서 내용이 연결한 외부 앱의 모델로 전달됩니다.'),
      ...(['codex', 'claude'] as const).map((client) => h('div', { key: client },
        h('label', null, `${client === 'codex' ? 'Codex' : 'Claude Code'} 등록 명령`, h('input', { readOnly: true, value: state.mcpCommands?.[client] ?? '', 'aria-label': `${client} 등록 명령` })),
        h('button', { disabled: busy || !state.mcpCommands, onClick: () => void run(() => bridge.copyMcpCommand(client)) }, `${client === 'codex' ? 'Codex' : 'Claude Code'} 명령 복사`)))),
    h('section', { className: 'card' }, h('h2', null, '이 기기의 자료'),
      h('p', null, state.persistence === 'memory' ? '연결 키는 이번 실행에만 보관됩니다. 앱을 다시 열면 재연결이 필요합니다.' : '연결 키는 운영체제 보안 저장소로 보호합니다.'),
      h('p', { className: 'muted' }, '기기에 저장한 문서와 대화는 별도로 암호화하지 않아요.')),
    state.legacyProvider && h('section', { className: 'card' }, h('h2', null, '세계관 지도'),
      !state.documents.length && h('p', null, '동기화 후 핵심 문서를 고를 수 있습니다.'),
      h('p', { className: 'muted' }, '대화를 시작할 때 AI에게 알려 줄 핵심 문서를 최대 12개 선택하세요. 설정놀이는 정사 문서만 알려 줍니다.'),
      h('div', { className: 'map-list' }, ...state.documents.map((doc) => h('label', { key: doc.id, className: 'check-label' },
        h('input', { type: 'checkbox', checked: state.mapIds.includes(doc.id), disabled: busy || state.syncing,
          onChange: (event) => { const checked = event.currentTarget.checked; void run(() => bridge.selectMap(checked ? [...state.mapIds, doc.id] : state.mapIds.filter((id) => id !== doc.id))); } }),
        `${doc.title}${doc.canon ? ' (정사)' : ''}`)))));
}
function authLabel(state: WikirimState): string {
  if (state.auth.status === 'signed-in') return state.auth.accountLabel;
  return state.auth.status === 'signing-in' ? '브라우저 로그인 대기' : '연결 안 됨';
}

export function WorldNavigation({ state, bridge, run, busy, onConversation }: ScreenProps & { onConversation: (device?: boolean) => void }) {
  const [root, setRoot] = useState(state.source?.rootId ?? '');
  const [view, setView] = useState(state.source?.viewId ?? '');
  const [expanded, setExpanded] = useState(false);
  useEffect(() => { setRoot(state.source?.rootId ?? ''); setView(state.source?.viewId ?? ''); }, [state.source?.rootId, state.source?.viewId]);
  return h('aside', { className: `world-navigation${expanded ? ' expanded' : ''}` },
    h('button', { className: 'nav-toggle', 'aria-expanded': expanded, onClick: () => setExpanded((open) => !open) }, state.shared ? '나의 세계관' : '세계관과 대화 목록'), h('div', { className: 'sidebar-content' },
    h('h2', null, '나의 세계관'),
    h('label', null, '숲', h('select', { 'aria-label': '숲', value: root, disabled: busy || !state.wikis.length, onChange: (event: ChangeEvent<HTMLSelectElement>) => { setRoot(event.currentTarget.value); setView(event.currentTarget.value); } },
      h('option', { value: '' }, '숲 선택'), ...state.wikis.map((wiki) => h('option', { key: wiki.id, value: wiki.id }, wiki.title)))),
    h('label', null, '조회 위키', h('select', { 'aria-label': '조회 위키', value: view, disabled: busy || !root, onChange: (event: ChangeEvent<HTMLSelectElement>) => setView(event.currentTarget.value) },
      h('option', { value: '' }, '조회 위키 선택'), ...state.wikis.filter((wiki) => inTree(wiki.id, root, state)).map((wiki) => h('option', { key: wiki.id, value: wiki.id }, wiki.title)))),
    h('button', { disabled: busy || !root || !view || state.wikiStatus !== 'connected', onClick: () => void run(async () => { await bridge.selectWorld(root, view); if(state.shared) onConversation(false); }) }, '세계관 선택'),
    syncPanel({state,bridge,run,busy}),

    state.wikiStatus === 'connected' && !state.shared && h('p', {className:'muted'}, '웹 대화를 이어가려면 대화 권한을 포함해 위키림에 다시 연결하세요.'),
    !state.shared && h('h2', null, '기기에만 저장된 대화'),
    state.legacyProvider && !state.shared && state.scope && h('section', null,
      h('p', { className: 'muted' }, '연결하면 30분 동안 같은 계정의 위키림 웹에서 최근 메시지 12개를 읽고 이 대화에 보낼 수 있습니다.'),
      h('button', { disabled: busy, onClick: () => void run(() => bridge.toggleConversationLink()) }, state.webCode ? '웹 연결 종료' : '웹 연결 코드 발급'),
      state.webCode && h('input', { readOnly: true, 'aria-label': '웹 연결 코드', value: state.webCode, onFocus: (e: { currentTarget: HTMLInputElement }) => e.currentTarget.select() })),
     state.legacyProvider && !state.shared && h('div', { className: 'actions' },
      ...['normal', 'play'].map((mode) => h('button', { key: mode, disabled: busy || !state.source,
        onClick: () => void run(async () => { await bridge.newConversation(mode); onConversation(); }) }, mode === 'play' ? '새 설정놀이' : '새 대화'))),
    !state.shared && !state.conversations.length && h('p', { className: 'muted' }, '아직 대화가 없습니다.'),
    !state.shared && h('ul', { className: 'conversation-list' }, ...state.conversations.map((item) => h('li', { key: item.scope.conversationId }, h('button', {
      disabled: busy, 'aria-current': item.scope.conversationId === state.scope?.conversationId ? 'true' : undefined,
      onClick: () => void run(async () => { await bridge.selectConversation(item.scope.conversationId); onConversation(); }),
    }, item.title))))));
}
function inTree(id: string, root: string, state: WikirimState): boolean {
  const seen = new Set<string>(); let current: string | null = id;
  while (current && !seen.has(current)) {
    if (current === root) return true;
    seen.add(current); current = state.wikis.find((wiki) => wiki.id === current)?.parentId ?? null;
  }
  return false;
}

export function syncPanel({state,bridge,run,busy}:ScreenProps) {
  const sync = state.sync;
  return h('section', { className: 'sync-panel', 'aria-label': '자료 동기화' }, h('h3', null, '자료 동기화'),
      h('p', null, state.syncing && !sync?.total ? '자료 준비 중' : sync?.available && !sync.pending ? '사용 가능' : '자료 준비 필요'),
      h('p', null, `처리 ${sync?.processed ?? 0} / ${sync?.total ?? 0}개`),
      state.syncing && h('progress', { max: sync?.total || 1, value: sync?.processed ?? 0, 'aria-label': '동기화 진행' }),
      h('p', { className: 'muted' }, `마지막 성공: ${koreanTime(sync?.lastSuccessAt)}`),
      sync?.retryAt && h('p', { className: 'muted' }, `다음 확인: ${koreanTime(sync.retryAt)}`),
      h('button', { disabled: busy || state.syncing || !state.source || state.wikiStatus !== 'connected', onClick: () => void run(() => bridge.synchronize()) }, '동기화'),
      state.syncing && h('button', { onClick: () => void run(() => bridge.pauseSync()) }, '동기화 일시 정지'));
}
