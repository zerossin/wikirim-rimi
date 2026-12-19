import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { bindCompanionIpc } from '../../packages/core/dist/electron/ipc.js';

const scope = { source: { serverId: 'server', accountId: 'account', rootId: 'root', viewId: 'view' }, conversationId: 'chat', modeId: 'normal', branchId: 'main' };
const message = { id: 'm1', scope, role: 'assistant', text: '합성 응답', createdAt: '2026-10-27', evidence: [], token: '합성 비밀' };

function fixture() {
  const handlers = new Map();
  const window = new EventEmitter();
  const frame = { url: 'file:///fixture.html' };
  const sent = [];
  window.isDestroyed = () => false;
  window.webContents = { mainFrame: frame, getURL: () => frame.url, send: (...args) => sent.push(args) };
  const event = { sender: window.webContents, senderFrame: frame };
  let listener;
  let calls = 0;
  let subscribed = true;
  const services = {
    isScopeAllowed: (value) => JSON.stringify(value) === JSON.stringify(scope),
    getAuthState: async () => ({ status: 'signed-in', accountLabel: '합성 계정', token: '합성 비밀' }),
    listMessages: async () => [message],
    sendMessage: async () => { calls++; }, interrupt: async () => { calls++; },
    onMessage: (receive) => { listener = receive; return () => { subscribed = false; }; },
  };
  const ipc = { handle: (channel, handler) => handlers.set(channel, handler), removeHandler: (channel) => handlers.delete(channel) };
  const dispose = bindCompanionIpc(ipc, window, frame.url, services);
  return { handlers, window, frame, sent, services, event, dispose, emit: (value) => listener(value),
    calls: () => calls, subscribed: () => subscribed,
    invoke: (channel, ...args) => handlers.get(`companion:${channel}`)(event, ...args) };
}

test('정상 IPC는 제한된 공개 필드만 보내고 종료 시 구독과 핸들러를 회수한다', async () => {
  const f = fixture();
  assert.deepEqual(await f.invoke('auth'), { status: 'signed-in', accountLabel: '합성 계정' });
  assert.equal((await f.invoke('list', scope, 10))[0].token, undefined);
  await f.invoke('send', { scope, text: '합성 질문' });
  await f.invoke('interrupt', scope);
  assert.equal(f.calls(), 2);
  f.emit(message);
  assert.equal(f.sent[0][1].token, undefined);
  f.emit({ ...message, scope: { ...scope, branchId: '다른 가지' } });
  assert.equal(f.sent.length, 1);
  f.window.emit('closed');
  assert.equal(f.handlers.size, 0);
  assert.equal(f.subscribed(), false);
  f.dispose();
});

test('발신 창·하위 프레임·변경된 URL과 잘못된 범위·분량을 서비스 호출 전에 거부한다', async () => {
  const f = fixture();
  const auth = f.handlers.get('companion:auth');
  for (const event of [{ ...f.event, sender: {} }, { ...f.event, senderFrame: { url: f.frame.url } }]) {
    await assert.rejects(auth(event), /요청을 처리/);
  }
  f.frame.url = 'https://invalid.example';
  await assert.rejects(f.invoke('auth'), /요청을 처리/);
  f.frame.url = 'file:///fixture.html';
  for (const input of [null, {}, { scope, text: '' }, { scope, text: 'x'.repeat(32769) },
    { scope: { ...scope, source: { ...scope.source, accountId: 'other' } }, text: '질문' }]) {
    await assert.rejects(f.invoke('send', input), /요청을 처리/);
  }
  for (const limit of [0, -1, 201, 1.5, '1', Infinity]) await assert.rejects(f.invoke('list', scope, limit));
  await assert.rejects(f.invoke('interrupt', scope, 'extra'));
  assert.equal(f.calls(), 0);
  f.dispose();
});

test('서비스 오류·다른 범위의 응답·조회 중 권한 회수를 화면에 전달하지 않는다', async () => {
  const f = fixture();
  f.services.getAuthState = async () => { throw new Error('합성 비밀 경로'); };
  await assert.rejects(f.invoke('auth'), { message: '요청을 처리할 수 없습니다.' });
  f.services.getAuthState = async () => ({ status: 'error', code: '합성 비밀', message: '합성 비밀' });
  assert.deepEqual(await f.invoke('auth'), { status: 'error', code: 'AUTH_ERROR', message: '연결 상태를 확인할 수 없습니다.' });
  f.services.listMessages = async () => [{ ...message, scope: { ...scope, modeId: 'other' } }];
  await assert.rejects(f.invoke('list', scope, 10));
  f.services.listMessages = async () => { f.services.isScopeAllowed = () => false; return [message]; };
  await assert.rejects(f.invoke('list', scope, 10));
  f.dispose();
});

test('중첩 근거에도 계약 외 비밀과 실행 URL을 전달하지 않는다', async () => {
  const f = fixture();
  const evidence = { source: { scope: { ...scope.source, secret: '숨김' }, documentId: 'doc', revisionId: 'rev', sourceViewId: 'view', version: 'v1', secret: '숨김' },
    title: '합성 근거', excerpt: '', syncedAt: 'now', url: 'javascript:alert(1)', secret: '숨김' };
  f.services.listMessages = async () => [{ ...message, evidence: [evidence] }];
  const projected = (await f.invoke('list', scope, 1))[0].evidence[0];
  assert.equal(JSON.stringify(projected).includes('숨김'), false);
  assert.equal(projected.url, undefined);
  f.dispose();
});
