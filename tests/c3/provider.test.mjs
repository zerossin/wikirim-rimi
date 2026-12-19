import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { CodexProvider } from '../../packages/core/dist/providers/codex/provider.js';
import { CodexRpc } from '../../packages/core/dist/providers/codex/rpc.js';
import { Conversations } from '../../packages/core/dist/providers/codex/conversations.js';
import { FakeChild, setup, input, tool, turn, threadResult, model, call, delta, finished, flush, nextState } from './support.mjs';

test('브라우저 로그인은 완료 알림과 ChatGPT 계정 조회 뒤에만 성공한다', async t => {
  const { provider, state, child } = await setup(t);
  assert.deepEqual(await provider.getAuthState(), { status: 'signed-out' });
  const states = [];
  const off = provider.onAuthState(state => states.push(state));
  const challenge = await provider.login('browser');
  assert.equal(challenge.method, 'browser');
  assert.ok(Date.parse(challenge.expiresAt) > Date.now());
  state.account = { type: 'chatgpt', email: 'synthetic@example.invalid', planType: 'pro' };
  assert.equal((await provider.getAuthState()).status, 'signing-in');
  child.notify('account/login/completed', { loginId: 'different-login', success: true });
  assert.equal(states.length, 1);
  const signedIn = nextState(provider, state => state.status === 'signed-in');
  child.notify('account/login/completed', { loginId: challenge.loginId, success: true });
  assert.equal((await signedIn).accountLabel, 'synthetic@example.invalid');
  assert.deepEqual(child.messages.find(message => message.method === 'account/login/start').params, { type: 'chatgpt' });
  await provider.logout();
  assert.equal(states.at(-1).status, 'signed-out');
  off();
  assert.equal((await provider.getAuthState()).status, 'signed-out');
});

test('같은 입력 묶음에서 로그인 시작 응답보다 먼저 도착한 완료 알림도 보존한다', async t => {
  const { provider, child, state, defaults } = await setup(t);
  child.handler = message => {
    defaults(message);
    if (message.method === 'account/login/start') {
      state.account = { type: 'chatgpt', email: null, planType: 'plus' };
      child.notify('account/login/completed', { loginId: state.loginId, success: true });
    }
  };
  const signedIn = nextState(provider, state => state.status === 'signed-in');
  await provider.login('device-code');
  assert.equal((await signedIn).accountLabel, 'ChatGPT 계정');
});

test('기기 코드 로그인 취소와 늦은 완료 알림은 새 로그인 상태를 덮지 않는다', async t => {
  const { provider, child, state } = await setup(t);
  const states = [];
  provider.onAuthState(state => states.push(state));
  const challenge = await provider.login('device-code');
  assert.equal(challenge.userCode, 'TEST-1234');
  await assert.rejects(provider.login('browser'), error => error.code === 'login-active');
  await provider.cancelLogin(challenge.loginId);
  assert.equal(states.at(-1).code, 'login-cancelled');
  state.loginId = 'new-synthetic-login';
  await provider.login('browser');
  child.notify('account/login/completed', { loginId: challenge.loginId, success: true });
  assert.equal((await provider.getAuthState()).loginId, state.loginId);
});

for (const trigger of ['cancel', 'abort', 'timeout']) {
  for (const outcome of ['success', 'error']) {
    test(`이전 로그인 ${trigger}의 지연된 ${outcome} 응답이 새 로그인 상태를 바꾸지 않는다`, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const { provider, child, state, defaults } = await setup(t, { loginTimeout: 20 });
      const states = [];
      provider.onAuthState(state => states.push(state));
      const controller = new AbortController();
      const original = await provider.login('browser', { signal: controller.signal });
      let cancellation;
      child.handler = message => { if (message.method === 'account/login/cancel') cancellation = message; else defaults(message); };
      let cancelling;
      if (trigger === 'cancel') cancelling = provider.cancelLogin(original.loginId);
      if (trigger === 'abort') controller.abort();
      if (trigger === 'timeout') t.mock.timers.tick(20);
      const settled = cancelling ? Promise.allSettled([cancelling]) : undefined;
      assert.equal(cancellation.params.loginId, original.loginId);
      state.loginId = 'new-synthetic-login';
      await provider.login('device-code');
      const count = states.length;
      if (outcome === 'success') defaults(cancellation);
      else child.send({ id: cancellation.id, error: { code: -32603, message: '합성 취소 실패' } });
      await settled;
      await flush();
      assert.equal(states.length, count);
      assert.deepEqual(states.at(-1), { status: 'signing-in', loginId: state.loginId });
      assert.equal((await provider.getAuthState()).loginId, state.loginId);
    });
  }
}

test('이전 취소 응답이 새 로그인의 성공 상태도 덮지 않는다', async t => {
  const { provider, child, state, defaults } = await setup(t);
  const states = [];
  provider.onAuthState(state => states.push(state));
  const original = await provider.login('browser');
  let cancellation;
  child.handler = message => { if (message.method === 'account/login/cancel') cancellation = message; else defaults(message); };
  const cancelling = provider.cancelLogin(original.loginId);
  state.loginId = 'new-synthetic-login';
  await provider.login('browser');
  state.account = { type: 'chatgpt', email: 'synthetic@example.invalid', planType: 'pro' };
  const signedIn = nextState(provider, state => state.status === 'signed-in');
  child.notify('account/login/completed', { loginId: state.loginId, success: true });
  await signedIn;
  defaults(cancellation);
  await cancelling;
  assert.equal(states.at(-1).status, 'signed-in');
});

test('이전 로그아웃의 취소 대기 중 시작한 새 로그인은 로그아웃하지 않는다', async t => {
  const { provider, child, state, defaults } = await setup(t);
  await provider.login('browser');
  let cancellation;
  child.handler = message => { if (message.method === 'account/login/cancel') cancellation = message; else defaults(message); };
  const loggingOut = provider.logout();
  state.loginId = 'new-synthetic-login';
  await provider.login('browser');
  defaults(cancellation);
  await loggingOut;
  assert.ok(!child.messages.some(message => message.method === 'account/logout'));
  assert.equal((await provider.getAuthState()).loginId, state.loginId);
});

test('지연된 이전 로그아웃 응답은 새 로그인 상태를 덮지 않는다', async t => {
  const { provider, child, state, defaults } = await setup(t);
  const states = [];
  provider.onAuthState(state => states.push(state));
  let logout;
  child.handler = message => { if (message.method === 'account/logout') logout = message; else defaults(message); };
  const loggingOut = provider.logout();
  state.loginId = 'new-synthetic-login';
  await provider.login('browser');
  defaults(logout);
  await loggingOut;
  assert.deepEqual(states.at(-1), { status: 'signing-in', loginId: state.loginId });
});

for (const [error, code] of [['synthetic callback error', 'login-callback-failed'], ['keyring unavailable', 'credential-store-unavailable']]) {
  test(`로그인 실패를 ${code}로 구분하고 서버 오류 원문을 노출하지 않는다`, async t => {
    const { provider, child } = await setup(t);
    const challenge = await provider.login('browser');
    const failed = nextState(provider, state => state.status === 'error');
    child.notify('account/login/completed', { loginId: challenge.loginId, success: false, error });
    const result = await failed;
    assert.equal(result.code, code);
    assert.ok(!result.message.includes(error));
  });
}

test('로그인 제한 시각에 공식 취소 요청을 보내고 시간 초과를 알린다', async t => {
  const { provider, child } = await setup(t, { loginTimeout: 20 });
  const expired = nextState(provider, state => state.code === 'login-timeout');
  const challenge = await provider.login('device-code');
  assert.equal((await expired).code, 'login-timeout');
  assert.ok(child.messages.some(message => message.method === 'account/login/cancel' && message.params.loginId === challenge.loginId));
});

test('로그인 시작 중 취소도 반환된 loginId를 취소하며 비공식 URL과 유료 인증을 거절한다', async t => {
  const { provider, child, defaults, state } = await setup(t);
  let pending;
  child.handler = message => { if (message.method === 'account/login/start') pending = message; else defaults(message); };
  const controller = new AbortController();
  const login = provider.login('browser', { signal: controller.signal });
  controller.abort();
  defaults(pending);
  await assert.rejects(login, error => error.code === 'aborted');
  assert.ok(child.messages.some(message => message.method === 'account/login/cancel'));
  child.handler = message => {
    if (message.method === 'account/login/start') child.result(message, { type: 'chatgpt', loginId: state.loginId, authUrl: 'https://example.invalid/login' });
    else defaults(message);
  };
  await assert.rejects(provider.login('browser'), error => error.code === 'login-url');
  state.account = { type: 'apiKey' };
  assert.equal((await provider.getAuthState()).code, 'auth-mode');
  await assert.rejects(provider.login('apiKey'), error => error.code === 'auth-mode');
});

test('모델 목록은 서버 순서·모델 slug를 보존하고 숨김 모델과 반복 페이지를 처리한다', async t => {
  const { provider, child, defaults } = await setup(t);
  child.handler = message => {
    if (message.method !== 'model/list') return defaults(message);
    child.result(message, message.params.cursor ? { data: [model('second')], nextCursor: null } :
      { data: [model('first'), model('hidden', true)], nextCursor: 'next' });
  };
  assert.deepEqual(await provider.listModels(), [{ id: 'first', name: '합성 first', efforts: [], defaultEffort: 'medium' }, { id: 'second', name: '합성 second', efforts: [], defaultEffort: 'medium' }]);
  child.handler = message => child.result(message, { data: [], nextCursor: 'repeated' });
  await assert.rejects(provider.listModels(), error => error.code === 'model-pagination');
});

test('서버 사용 한도를 가공 없이 조회·구독하고 해제한다', async t => {
  const { provider, child } = await setup(t);
  const limits = await provider.getRateLimits();
  assert.equal(limits.rateLimits.primary.usedPercent, 25);
  const received = [];
  const off = provider.onRateLimits(value => received.push(value));
  child.notify('account/rateLimits/updated', limits);
  off();
  child.notify('account/rateLimits/updated', limits);
  assert.deepEqual(received, [limits]);
});

test('대화 시작 제한을 적용하고 JSONL 응답보다 이른 연속 조각·완료를 유실 없이 전달한다', async t => {
  const { provider, child, defaults, directory } = await setup(t);
  const conversation = await provider.startConversation(input);
  const request = child.messages.find(message => message.method === 'thread/start').params;
  assert.equal(request.modelProvider, 'openai');
  assert.equal(request.approvalPolicy, 'on-request');
  assert.equal(request.sandbox, 'read-only');
  assert.equal(request.developerInstructions, input.instructions);
  assert.equal(request.cwd, directory);
  assert.equal(Object.hasOwn(request, 'environments'), false);
  assert.deepEqual(request.dynamicTools, [{ type: 'function', ...tool }]);
  child.handler = message => {
    if (message.method === 'turn/start') child.send(delta(conversation.id, 'turn-early', '가'), delta(conversation.id, 'turn-early', '나'),
      finished(conversation.id, 'turn-early'), { id: message.id, result: { turn: turn('turn-early') } });
    else defaults(message);
  };
  const events = await Array.fromAsync(provider.respond({ conversationId: conversation.id, text: '합성 질문' }));
  assert.deepEqual(events.map(event => event.type), ['text-delta', 'text-delta', 'completed']);
  assert.equal(events.slice(0, 2).map(event => event.text).join(''), '가나');
});

test('동시 대화의 조각과 도구를 분리하고 잘못된 범위·이름·중복 도구 호출을 거절한다', async t => {
  const { provider, child, defaults } = await setup(t);
  const a = await provider.startConversation(input);
  const b = await provider.startConversation(input);
  child.handler = message => {
    if (message.method === 'turn/start') child.result(message, { turn: turn(`turn-${message.params.threadId}`) });
    else defaults(message);
  };
  const streamA = provider.respond({ conversationId: a.id, text: '합성 A' })[Symbol.asyncIterator]();
  const streamB = provider.respond({ conversationId: b.id, text: '합성 B' })[Symbol.asyncIterator]();
  const waitingA = streamA.next();
  const waitingB = streamB.next();
  await flush();
  const turnA = `turn-${a.id}`;
  const turnB = `turn-${b.id}`;
  child.send(call('allowed', a.id, turnA), call('wrong-thread', 'foreign', turnA), call('wrong-turn', a.id, turnB),
    call('wrong-tool', a.id, turnA, { tool: 'shell' }), call('namespace', a.id, turnA, { namespace: 'external' }),
    call('duplicate', a.id, turnA, { callId: 'call-allowed' }), delta(b.id, turnB, 'B'));
  assert.equal((await waitingA).value.type, 'tool-call');
  assert.equal((await waitingB).value.text, 'B');
  assert.equal(child.messages.filter(message => message.error).length, 5);
  await assert.rejects(provider.submitToolResult({ conversationId: b.id, callId: 'call-allowed', result: {} }), error => error.code === 'unknown-tool-call');
  await provider.submitToolResult({ conversationId: a.id, callId: 'call-allowed', result: { found: true } });
  const reply = child.messages.find(message => message.id === 'allowed');
  assert.deepEqual(JSON.parse(reply.result.contentItems[0].text), { found: true });
  await assert.rejects(provider.submitToolResult({ conversationId: a.id, callId: 'call-allowed', result: {} }), error => error.code === 'unknown-tool-call');
  child.send(finished(a.id, turnA), finished(b.id, turnB));
  assert.equal((await streamA.next()).value.type, 'completed');
  assert.equal((await streamB.next()).value.type, 'completed');
  assert.equal((await streamA.next()).done, true);
  assert.equal((await streamB.next()).done, true);
});

test('중단·AbortSignal·소비자 조기 해제는 해당 응답을 중단하고 중복 응답을 막는다', async t => {
  const { provider, child, defaults } = await setup(t);
  const conversation = await provider.startConversation(input);
  for (const mode of ['interrupt', 'abort', 'return']) {
    child.handler = message => {
      defaults(message);
      if (message.method === 'turn/start') child.send(delta(conversation.id, 'synthetic-turn', mode));
    };
    const controller = new AbortController();
    const stream = provider.respond({ conversationId: conversation.id, text: mode }, { signal: controller.signal })[Symbol.asyncIterator]();
    assert.equal((await stream.next()).value.text, mode);
    await assert.rejects(async () => Array.fromAsync(provider.respond({ conversationId: conversation.id, text: '겹친 질문' })), error => error.code === 'turn-active');
    await assert.rejects(provider.interrupt(conversation.id, 'foreign-turn'), error => error.code === 'unknown-turn');
    if (mode === 'return') await stream.return();
    else {
      if (mode === 'interrupt') await provider.interrupt(conversation.id, 'synthetic-turn');
      else controller.abort();
      assert.equal((await stream.next()).value.type, 'interrupted');
      assert.equal((await stream.next()).done, true);
    }
  }
  assert.equal(child.messages.filter(message => message.method === 'turn/interrupt').length, 3);
});

test('응답 시작의 RPC 결과 전에 온 취소도 식별자를 받은 뒤 중단한다', async t => {
  const { provider, child, defaults } = await setup(t);
  const conversation = await provider.startConversation(input);
  let pending;
  child.handler = message => { if (message.method === 'turn/start') pending = message; else defaults(message); };
  const controller = new AbortController();
  const stream = provider.respond({ conversationId: conversation.id, text: '합성 질문' }, { signal: controller.signal })[Symbol.asyncIterator]();
  const first = stream.next();
  controller.abort();
  defaults(pending);
  assert.equal((await first).value.type, 'interrupted');
  assert.equal((await stream.next()).done, true);
});

for (const action of ['return', 'throw']) {
  test(`응답 조각을 기다리는 next() 중에도 ${action}()이 중단하고 대기를 끝낸다`, async t => {
    const { provider, child, defaults } = await setup(t);
    const conversation = await provider.startConversation(input);
    child.handler = message => {
      if (message.method === 'turn/interrupt') child.result(message, {});
      else defaults(message);
    };
    const stream = provider.respond({ conversationId: conversation.id, text: '합성 대기' })[Symbol.asyncIterator]();
    const pending = stream.next();
    await flush();
    const reason = new Error('합성 소비자 오류');
    const closing = action === 'return' ? stream.return() : stream.throw(reason);
    const settled = Promise.allSettled([pending, closing]);
    await flush();
    assert.equal(child.messages.filter(message => message.method === 'turn/interrupt').length, 1);
    const [next, closed] = await settled;
    assert.deepEqual(next, { status: 'fulfilled', value: { value: undefined, done: true } });
    if (action === 'return') assert.equal(closed.value.done, true);
    else { assert.equal(closed.status, 'rejected'); assert.equal(closed.reason, reason); }
    assert.equal((await stream.next()).done, true);
    const again = provider.respond({ conversationId: conversation.id, text: '합성 다음 응답' })[Symbol.asyncIterator]();
    const waiting = again.next();
    await flush();
    child.send(finished(conversation.id, 'synthetic-turn'));
    assert.equal((await waiting).value.type, 'completed');
    await again.return();
  });
}

test('응답 시작 확인 전 return()도 식별자를 받는 즉시 중단하고 끝난다', async t => {
  const { provider, child, defaults } = await setup(t);
  const conversation = await provider.startConversation(input);
  let starting;
  child.handler = message => {
    if (message.method === 'turn/start') starting = message;
    else if (message.method === 'turn/interrupt') child.result(message, {});
    else defaults(message);
  };
  const stream = provider.respond({ conversationId: conversation.id, text: '합성 시작 대기' })[Symbol.asyncIterator]();
  const pending = stream.next();
  const closing = stream.return();
  const settled = Promise.allSettled([pending, closing]);
  defaults(starting);
  await flush();
  assert.equal(child.messages.filter(message => message.method === 'turn/interrupt').length, 1);
  assert.ok((await settled).every(result => result.status === 'fulfilled' && result.value.done));
});

test('응답 대기 중 return()은 중단 요청의 실패도 호출자에게 전달한다', async t => {
  const { provider, child, defaults } = await setup(t);
  const conversation = await provider.startConversation(input);
  child.handler = message => {
    if (message.method === 'turn/interrupt') child.send({ id: message.id, error: { code: -32603, message: '합성 중단 실패' } });
    else defaults(message);
  };
  const stream = provider.respond({ conversationId: conversation.id, text: '합성 응답 대기' })[Symbol.asyncIterator]();
  const pending = stream.next();
  await flush();
  const results = await Promise.allSettled([pending, stream.return()]);
  assert.ok(results.every(result => result.status === 'rejected' && result.reason.code === 'rpc-error'));
});

test('실패·사용 한도 초과를 완료와 구분하며 유료 API로 전환하지 않는다', async t => {
  const { provider, child, defaults } = await setup(t);
  const conversation = await provider.startConversation(input);
  child.handler = message => {
    defaults(message);
    if (message.method === 'turn/start') child.send(finished(conversation.id, 'synthetic-turn', 'failed', { message: 'synthetic-only', codexErrorInfo: 'usageLimitExceeded' }));
  };
  const events = await Array.fromAsync(provider.respond({ conversationId: conversation.id, text: '합성 질문' }));
  assert.deepEqual(events.map(event => event.type), ['error']);
  assert.equal(events[0].code, 'usage-limit');
  assert.equal(child.messages.filter(message => message.method === 'turn/start').length, 1);
  assert.ok(!child.messages.some(message => message.method === 'account/login/start'));
});

test('연결 종료가 대기 응답에 전파되고 등록되지 않은 대화·도구를 실행하지 않는다', async t => {
  const { provider, child } = await setup(t);
  await assert.rejects(provider.resumeConversation('../foreign'), error => error.code === 'unknown-conversation');
  assert.throws(() => provider.respond({ conversationId: 'foreign', text: 'x' }), error => error.code === 'unknown-conversation');
  await assert.rejects(provider.startConversation({ ...input, tools: [tool, tool] }), error => error.code === 'tool-name');
  const conversation = await provider.startConversation(input);
  const stream = provider.respond({ conversationId: conversation.id, text: '합성 질문' })[Symbol.asyncIterator]();
  const pending = stream.next();
  await flush();
  child.kill();
  await assert.rejects(pending, error => error.code === 'process-exited');
});

test('새 제공자 인스턴스가 저장한 대화와 도구 허용 목록을 복원하고 제한을 재적용한다', async t => {
  const { provider, directory } = await setup(t);
  const original = await provider.startConversation(input);
  await provider.close();
  const child = new FakeChild();
  const rpc = new CodexRpc(child);
  const resumed = new CodexProvider(rpc, directory, new Conversations(join(directory, 'conversations')));
  t.after(() => resumed.close());
  child.handler = message => {
    if (message.method === 'thread/resume') child.result(message, threadResult(message.params.threadId, directory));
    if (message.method === 'turn/start') {
      child.result(message, { turn: turn('resumed-turn') });
      child.send(call('resumed-call', original.id, 'resumed-turn'), finished(original.id, 'resumed-turn'));
    }
  };
  assert.deepEqual(await resumed.resumeConversation(original.id), original);
  const params = child.messages[0].params;
  assert.equal(params.sandbox, 'read-only');
  assert.equal(params.approvalPolicy, 'on-request');
  assert.equal(params.developerInstructions, input.instructions);
  assert.equal(params.cwd, directory);
  const events = await Array.fromAsync(resumed.respond({ conversationId: original.id, text: '합성 재개' }));
  assert.deepEqual(events.map(event => event.type), ['tool-call', 'completed']);
  assert.equal(events[0].name, tool.name);
});
