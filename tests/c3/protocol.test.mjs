import assert from 'node:assert/strict';
import test from 'node:test';
import { CodexRpc } from '../../packages/core/dist/providers/codex/rpc.js';
import { Protocol } from '../../packages/core/dist/providers/codex/protocol.js';
import { EventQueue } from '../../packages/core/dist/providers/codex/queue.js';
import { runtimeEnvironment, runtimeConfiguration } from '../../packages/core/dist/providers/codex/runtime.js';
import { FakeChild, delta } from './support.mjs';

test('고정 스키마는 방향별 params/result를 검증하고 상류 추가 필드를 보존한다', () => {
  const protocol = new Protocol();
  protocol.validate('clientRequests', 'account/read', 0, { refreshToken: false, futureField: true });
  protocol.validate('clientRequests', 'account/read', 1, { account: null, requiresOpenaiAuth: true, futureField: true });
  protocol.validate('notifications', 'item/agentMessage/delta', 0, delta('thread', 'turn', '조각').params);
  assert.throws(() => protocol.validate('clientRequests', 'account/read', 1, { account: 3 }), /프로토콜 형식/);
  assert.throws(() => protocol.validate('notifications', 'account/read', 0, {}), /지원하지 않는/);
  assert.throws(() => protocol.validate('clientRequests', 'turn/start', 0, { threadId: 't', input: [{ type: 'skill' }] }), /프로토콜 형식/);
});

test('분할 UTF-8 JSONL과 한 묶음의 연속 알림을 순서대로 전달하고 응답 id를 연결한다', async t => {
  const child = new FakeChild();
  const rpc = new CodexRpc(child);
  t.after(() => rpc.close());
  const events = [];
  rpc.onMessage = message => events.push(message.params.delta);
  const wire = Buffer.from(JSON.stringify(delta('thread', 'turn', '한글')) + '\n');
  const split = wire.indexOf(Buffer.from('한')) + 1;
  child.stdout.write(wire.subarray(0, split));
  child.stdout.write(wire.subarray(split));
  child.send(delta('thread', 'turn', 'a'), delta('thread', 'turn', 'b'));
  assert.deepEqual(events, ['한글', 'a', 'b']);
  const first = rpc.request('account/read', {});
  const second = rpc.request('model/list', {});
  const [a, b] = child.messages;
  child.send({ id: b.id, result: { data: [] } }, { id: a.id, result: { account: null, requiresOpenaiAuth: true } });
  assert.deepEqual(await first, { account: null, requiresOpenaiAuth: true });
  assert.deepEqual(await second, { data: [] });
});

test('미등록 요청은 승인 카드 계층으로 전달하고 알 수 없는 알림은 무시한다', async t => {
  const child = new FakeChild();
  const rpc = new CodexRpc(child);
  t.after(() => rpc.close());
  let delivered = 0;
  rpc.onMessage = () => delivered++;
  child.send({ id: 'approval', method: 'future/requestApproval', params: { command: 'synthetic' } },
    { id: 'refresh', method: 'account/chatgptAuthTokens/refresh', params: {} }, { method: 'future/notification', params: {} });
  assert.equal(delivered, 2);
  assert.equal(child.messages.length, 0);
});

for (const [name, breakConnection] of [
  ['잘못된 JSON', child => child.stdout.write('{broken}\n')],
  ['잘린 JSONL', child => child.stdout.end('{"id":1')],
  ['잘못된 메시지 봉투', child => child.send({ invalid: true })],
  ['잘못된 RPC 결과', child => child.send({ id: 1, result: { account: 3 } })],
  ['메시지 한도', child => child.stdout.write('x'.repeat(64 * 1024 * 1024 + 1))],
  ['프로세스 종료', child => child.kill()],
]) {
  test(`${name}는 모든 대기 RPC를 실패시킨다`, async t => {
    const child = new FakeChild();
    const rpc = new CodexRpc(child);
    t.after(() => rpc.close());
    const pending = [rpc.request('account/read', {}), rpc.request('model/list', {})];
    const settled = Promise.allSettled(pending);
    breakConnection(child);
    const results = await settled;
    assert.ok(results.every(result => result.status === 'rejected'));
  });
}

test('RPC 시간 초과는 프로세스를 닫으며 잘못된 결과도 연결 실패로 전달한다', async t => {
  const child = new FakeChild();
  const rpc = new CodexRpc(child, 10);
  t.after(() => rpc.close());
  await assert.rejects(rpc.request('account/read', {}), error => error.code === 'rpc-timeout');
  assert.equal(child.killed, true);
  const malformed = new FakeChild();
  const second = new CodexRpc(malformed);
  t.after(() => second.close());
  malformed.handler = message => malformed.result(message, { account: 123 });
  await assert.rejects(second.request('account/read', {}), error => error.code === 'invalid-protocol');
  assert.equal(malformed.killed, true);
});

test('대기 스트림은 순서와 완료를 보존하고 쌓인 응답의 한도를 강제한다', async () => {
  const queue = new EventQueue();
  const first = queue.next();
  queue.push('a'); queue.push('b'); queue.finish();
  assert.deepEqual(await first, { done: false, value: 'a' });
  assert.deepEqual(await queue.next(), { done: false, value: 'b' });
  assert.equal((await queue.next()).done, true);
  const overflow = new EventQueue();
  assert.throws(() => overflow.push('x'.repeat(4 * 1024 * 1024)), /너무 느려/);
});

test('실행 환경은 자격증명·전역 Codex 설정을 상속하지 않고 평문 저장을 거절한다', () => {
  const before = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'synthetic-key-not-a-credential';
  try {
    const env = runtimeEnvironment('synthetic-home');
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.CODEX_HOME, 'synthetic-home');
    assert.equal(env.USERPROFILE, 'synthetic-home');
    for (const store of ['auto', 'file']) assert.throws(() => runtimeConfiguration(store), /메모리 인증만/);
    assert.match(runtimeConfiguration('keyring'), /forced_login_method = "chatgpt"/);
    assert.match(runtimeConfiguration('ephemeral'), /cli_auth_credentials_store = "ephemeral"/);
  } finally {
    if (before === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = before;
  }
});
