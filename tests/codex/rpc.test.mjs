import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { TestRpc } from '../../scripts/codex/rpc.mjs';

function peer(t, timeout = 200) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  const rpc = new TestRpc(child, timeout);
  t.after(() => { child.emit('close'); rpc.reader.close(); child.stdin.destroy(); child.stdout.destroy(); });
  return { child, rpc };
}

test('나뉜 JSONL·한국어 UTF-8·한 번에 온 알림을 처리한다', async t => {
  const { child, rpc } = peer(t);
  let wire = '';
  child.stdin.on('data', bytes => { wire += bytes; });
  const request = rpc.request('initialize', {});
  const id = JSON.parse(wire).id;
  const line = Buffer.from(JSON.stringify({ id, result: { text: '합성 응답' } }) + '\r\n' +
    JSON.stringify({ method: 'turn/completed', params: { status: 'completed' } }) + '\n');
  const split = line.indexOf(Buffer.from('합성')) + 1;
  child.stdout.write(line.subarray(0, split));
  child.stdout.write(line.subarray(split));
  assert.deepEqual(await request, { text: '합성 응답' });
  assert.equal((await rpc.next('turn/completed')).params.status, 'completed');
});

test('알 수 없는 권한·실행 요청을 자동 거절한다', async t => {
  const { child, rpc } = peer(t);
  let wire = '';
  child.stdin.on('data', bytes => { wire += bytes; });
  child.stdout.write(JSON.stringify({ id: 99, method: 'item/commandExecution/requestApproval', params: {} }) + '\n');
  assert.equal(JSON.parse(wire).error.code, -32601);
  assert.equal(JSON.parse(wire).id, 99);
  assert.equal(rpc.messages.length, 0);
});

test('동적 도구 요청만 시험 실행자에게 전달한다', async t => {
  const { child, rpc } = peer(t);
  child.stdout.write(JSON.stringify({ id: 42, method: 'item/tool/call', params: { tool: 'lookup_fixture' } }) + '\n');
  assert.equal((await rpc.next('item/tool/call')).id, 42);
});

test('대기 중 연속 수신한 같은 알림을 하나씩 순서대로 보존한다', async t => {
  const { child, rpc } = peer(t);
  const method = 'item/agentMessage/delta';
  const first = rpc.next(method);
  child.stdout.write([1, 2, 3].map(sequence => JSON.stringify({ method, params: { sequence } }) + '\n').join(''));
  assert.equal((await first).params.sequence, 1);
  assert.equal(rpc.messages.length, 2);
  assert.equal((await rpc.next(method)).params.sequence, 2);
  assert.equal((await rpc.next(method)).params.sequence, 3);
  assert.equal(rpc.waiters.size, 0);
});

test('동시 대기자도 연속 알림 하나씩만 소비한다', async t => {
  const { child, rpc } = peer(t);
  const method = 'turn/completed';
  const results = Promise.all([rpc.next(method), rpc.next(method)]);
  child.stdout.write([1, 2].map(sequence => JSON.stringify({ method, params: { sequence } }) + '\n').join(''));
  assert.deepEqual((await results).map(message => message.params.sequence), [1, 2]);
  assert.equal(rpc.waiters.size, 0);
});

test('잘못된 JSON·RPC 오류·시간 초과를 실패로 반환한다', async t => {
  const { child, rpc } = peer(t, 20);
  const pending = rpc.request('thread/start', {});
  child.stdout.write('{invalid}\n');
  await assert.rejects(pending, SyntaxError);
  const second = peer(t, 20);
  const failure = second.rpc.request('thread/resume', {});
  second.child.stdout.write(JSON.stringify({ id: 1, error: { code: -32600, message: '합성 오류' } }) + '\n');
  await assert.rejects(failure, /RPC -32600/);
  await assert.rejects(second.rpc.request('no-response', {}), /시간 초과/);
  assert.equal(second.rpc.pending.size, 0);
  await assert.rejects(second.rpc.next('no-notification'), /시간 초과/);
  assert.equal(second.rpc.waiters.size, 0);
});

test('프로세스 시작 실패는 종료를 무한히 기다리지 않는다', async t => {
  const { child, rpc } = peer(t);
  const pending = rpc.request('initialize', {});
  child.emit('error', new Error('합성 시작 실패'));
  await assert.rejects(pending, /합성 시작 실패/);
  await rpc.close();
});
