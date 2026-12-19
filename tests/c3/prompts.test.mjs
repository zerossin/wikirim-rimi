import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, input, turn, finished, flush } from './support.mjs';

const schema = { type: 'object', properties: { name: { type: 'string', minLength: 1 }, count: { type: 'integer', minimum: 1 }, ok: { type: 'boolean' } }, required: ['name', 'count', 'ok'] };
async function pending(t, method, params, envelope = 'thread') {
  const f = await setup(t); const conversation = await f.provider.startConversation(input);
  f.child.handler = (message) => {
    if (message.method !== 'turn/start') return f.defaults(message);
    f.child.result(message, { turn: turn('approval-turn') });
    const request = { id: 'request', method };
    if (envelope !== 'omitted') request.params = envelope === 'empty' ? {} : { threadId: conversation.id, turnId: 'approval-turn', ...params };
    f.child.send(request);
  };
  const stream = f.provider.respond({ conversationId: conversation.id, text: '합성 승인 요청' });
  const event = (await stream.next()).value;
  assert.equal(event.type, 'prompt'); assert.equal(event.turnId, 'approval-turn');
  assert.equal(f.child.messages.some((message) => message.id === 'request'), false);
  return { ...f, conversation, stream, prompt: event.prompt, finish: async () => {
    f.child.send(finished(conversation.id, 'approval-turn')); assert.equal((await stream.next()).value.type, 'completed'); await stream.return();
  } };
}

for (const mode of ['form', 'openai/form', 'openaiForm']) test(`${mode}: 입력 양식을 카드로 전달하고 검증한 값만 공식 응답으로 보낸다`, async (t) => {
  const f = await pending(t, 'mcpServer/elicitation/request', { serverName: '합성 앱', mode, message: '입력해 주세요', requestedSchema: schema });
  assert.equal(f.prompt.kind, 'form');
  await assert.rejects(f.provider.answerPrompt({ conversationId: f.conversation.id, promptId: f.prompt.id, answer: { response: { name: '', count: 0, ok: 'yes' } } }));
  assert.equal(f.child.messages.some((message) => message.id === 'request'), false);
  const content = { name: '합성 사용자', count: 2, ok: false };
  await f.provider.answerPrompt({ conversationId: f.conversation.id, promptId: f.prompt.id, answer: { response: content } });
  assert.deepEqual(f.child.messages.find((message) => message.id === 'request').result, { action: 'accept', content }); await f.finish();
});

test('본인 확인 요청은 카드로 전달하고 사용자 증명만 회신한다', async (t) => {
  const f = await pending(t, 'mcpServer/elicitation/request', { serverName: '합성 앱', mode: 'openai/userVerification', title: '본인 확인', description: '장치 증명 요청', challenge: 'synthetic-challenge' });
  assert.equal(f.prompt.kind, 'provider-request'); assert.equal(f.prompt.params.challenge, 'synthetic-challenge');
  await f.provider.answerPrompt({ conversationId: f.conversation.id, promptId: f.prompt.id, answer: { response: { proof: 'synthetic-user-proof' } } });
  assert.deepEqual(f.child.messages.find((message) => message.id === 'request').result, { action: 'accept', content: { proof: 'synthetic-user-proof' } }); await f.finish();
});

test('미등록 승인도 카드로 전달하며 사용자 회신 전에는 거절하거나 허용하지 않는다', async (t) => {
  const f = await pending(t, 'future/requestApproval', { request: '합성 작업' });
  assert.equal(f.prompt.kind, 'provider-request');
  await f.provider.answerPrompt({ conversationId: f.conversation.id, promptId: f.prompt.id, answer: { response: { decision: 'accept' } } });
  assert.deepEqual(f.child.messages.find((message) => message.id === 'request').result, { decision: 'accept' }); await f.finish();
});

for (const [envelope, label] of [['empty', '빈 인수 객체'], ['omitted', '인수 생략']]) test(`미등록 승인의 ${label}도 현재 차례 카드로 전달하고 연결을 유지한다`, async (t) => {
  const f = await pending(t, 'future/requestApproval', {}, envelope);
  assert.equal(f.prompt.kind, 'provider-request'); assert.deepEqual(f.prompt.params, {});
  assert.equal(f.child.killed, false);
  await f.provider.answerPrompt({ conversationId: f.conversation.id, promptId: f.prompt.id, answer: { response: { decision: 'accept' } } });
  assert.deepEqual(f.child.messages.find((message) => message.id === 'request').result, { decision: 'accept' }); await f.finish();
  assert.equal((await f.provider.listModels()).length, 1); assert.equal(f.child.killed, false);
});

test('알려진 승인 메서드는 필수 인수 검증을 유지한다', async (t) => {
  const f = await setup(t); const conversation = await f.provider.startConversation(input);
  f.child.handler = (message) => {
    if (message.method !== 'turn/start') return f.defaults(message);
    f.child.result(message, { turn: turn('approval-turn') });
    f.child.send({ id: 'invalid-known', method: 'item/commandExecution/requestApproval' });
  };
  await assert.rejects(Array.fromAsync(f.provider.respond({ conversationId: conversation.id, text: '합성 필수 인수 검사' })), { code: 'invalid-protocol' });
  assert.equal(f.child.killed, true);
});

test('입력 양식을 기다리는 중 사용자 중단은 공식 거절로 끝낸다', async (t) => {
  const f = await pending(t, 'mcpServer/elicitation/request', { serverName: '합성 앱', mode: 'form', message: '입력', requestedSchema: schema });
  await f.provider.interrupt(f.conversation.id, 'approval-turn'); await flush();
  assert.deepEqual(f.child.messages.find((message) => message.id === 'request').result, { action: 'decline', content: null });
  assert.equal((await f.stream.next()).value.type, 'interrupted'); await f.stream.return();
});
