import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { CompanionView, ComparisonView, MemoryView, companionStyles } from '@companion/core/react';

const scope = { source: { serverId: 'sample', accountId: 'sample', rootId: 'sample', viewId: 'sample' },
  conversationId: 'sample', modeId: 'normal', branchId: 'main' };
const app = { id: 'sample', name: '합성 자료 앱', modes: [{ id: 'normal', name: '일반 대화' }], screens: [] };
let listener;
let finishHistory;
let finishSend;
let finishApproval;
const calls = [];
const subscriptions = { started: 0, stopped: 0, history: 0 };
const bridge = {
  getAuthState: async () => ({ status: 'signed-out' }),
  listMessages: () => {
    subscriptions.history++;
    if (window.failHistory) return Promise.reject(new Error('합성 오류'));
    return window.delayHistory ? new Promise((resolve) => { finishHistory = resolve; }) : Promise.resolve([]);
  },
  sendMessage: (input) => { calls.push(['send', input]); return new Promise((resolve, reject) => { finishSend = { resolve, reject }; }); },
  interrupt: async (input) => { calls.push(['interrupt', input]); },
  onMessage: (callback) => {
    subscriptions.started++;
    listener = callback;
    return () => { subscriptions.stopped++; listener = null; };
  },
};
const comparison = { id: 'proposal', contentHash: 'synthetic-hash', baseRevisionId: 'r1',
  before: { title: '가상 문서', body: '첫 문장\n기존 설정' },
  after: { title: '가상 문서 개정', body: '첫 문장\n새 설정\n<script>window.injected=true</script>' },
  validation: ['문서 형식 확인 완료'], canonImpact: '새 판을 만들고 정사 채택 결과를 별도로 확인합니다.' };
const style = document.createElement('style');
style.textContent = companionStyles;
document.head.append(style);
const root = createRoot(document.getElementById('root'));
window.fixture = {
  scope, calls, comparison, subscriptions,
  message: (id, text, extra = {}) => ({ id, text, scope, role: 'assistant', createdAt: '2026-01-01T00:00:00Z', evidence: [], ...extra }),
  emit: (message) => listener?.(message),
  resolveHistory: (messages) => finishHistory(messages),
  rejectSend: () => finishSend.reject(new Error('합성 오류')),
  resolveSend: () => finishSend.resolve(),
  resolveApproval: (result) => finishApproval(result),
  chat: (next = scope, responding = false, replaceBridge = false) => root.render(h(CompanionView, {
    app, bridge: replaceBridge ? { ...bridge } : bridge, context: { scope: next }, responding })),
  memory: (events, extra = {}) => root.render(h(MemoryView, { scope, events,
    onOpenMessage: (id) => calls.push(['message', id]), ...extra })),
  compare: (next = comparison) => root.render(h(ComparisonView, { comparison: next,
    onApprove: (item) => { calls.push(['approve', item]); return new Promise((resolve) => { finishApproval = resolve; }); },
    onRevise: (item) => calls.push(['revise', item]), onDiscard: (item) => calls.push(['discard', item]) })),
};
