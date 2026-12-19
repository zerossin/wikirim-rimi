import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApprovalLedger, createToolRegistry } from '../../packages/core/dist/tools/registry.js';

function fixture() {
  const context = { connectionId: 'connection', actor: 'model', scope: { source: {
    serverId: 'server', accountId: 'account', rootId: 'root', viewId: 'view' }, conversationId: 'chat', branchId: 'main', modeId: 'normal' } };
  let current = structuredClone(context);
  let allowed = true;
  let clock = 0;
  const approvals = new ApprovalLedger(() => clock);
  const calls = [];
  const registry = createToolRegistry({ modes: [
    { id: 'normal', allowDocumentChanges: true }, { id: 'play', allowDocumentChanges: false },
  ], currentContext: () => current, isAllowed: () => allowed, approvals, documentChangeTools: ['propose', 'apply'] });
  const tool = { name: 'read', description: '합성 도구', inputSchema: { type: 'object', properties: {
    title: { type: 'string', minLength: 1 }, count: { type: 'integer', minimum: 1 } }, required: ['title'], additionalProperties: false },
    modes: ['normal', 'play'], execution: 'model', approval: 'none', execute: async (input, ctx) => { calls.push({ input, ctx }); return { ok: true }; } };
  registry.register(tool);
  registry.register({ ...tool, name: 'propose' });
  registry.register({ ...tool, name: 'apply', execution: 'user-only', approval: 'required' });
  return { registry, context, approvals, calls, tool, setCurrent: (value) => { current = value; },
    deny: () => { allowed = false; }, advance: () => { clock += 300000; } };
}

test('목록과 실행 모두 사용자 전용·승인 경로와 모델 경로를 분리한다', async () => {
  const f = fixture();
  assert.deepEqual(f.registry.listForModel(f.context).map((tool) => tool.name), ['read', 'propose']);
  await assert.rejects(f.registry.executeModel('apply', { title: '합성' }, f.context));
  await assert.rejects(f.registry.executeModel('read', { title: '합성' }, { ...f.context, actor: 'user' }));
  await f.registry.executeModel('read', { title: '합성' }, f.context);
  assert.equal(f.calls.length, 1);
});

test('JSON Schema, 이름 충돌과 알 수 없는 도구를 검증한다', async () => {
  const f = fixture();
  assert.throws(() => f.registry.register(f.tool), /중복/);
  assert.throws(() => f.registry.register({ ...f.tool, name: 'bad', inputSchema: { type: 'not-a-type' } }));
  for (const input of [{}, { title: '' }, { title: 3 }, { title: '합성', count: 1.5 }, { title: '합성', approved: true }]) {
    await assert.rejects(f.registry.executeModel('read', input, f.context), /입력/);
  }
  await assert.rejects(f.registry.executeModel('missing', {}, f.context));
  assert.equal(f.calls.length, 0);
});

test('설정놀이 변경 도구, 오래된 모드·세계관·계정·가지·연결과 철회 권한을 차단한다', async () => {
  const f = fixture();
  const play = structuredClone(f.context);
  play.scope.modeId = 'play';
  f.setCurrent(play);
  assert.deepEqual(f.registry.listForModel(play).map((tool) => tool.name), ['read']);
  await assert.rejects(f.registry.executeModel('propose', { title: '합성' }, play));
  await assert.rejects(f.registry.executeModel('read', { title: '합성' }, f.context));
  for (const key of ['serverId', 'accountId', 'rootId', 'viewId']) {
    const other = structuredClone(f.context);
    other.scope.source[key] = 'other';
    f.setCurrent(other);
    await assert.rejects(f.registry.executeModel('read', { title: '합성' }, f.context));
  }
  for (const key of ['conversationId', 'branchId']) {
    const other = structuredClone(f.context);
    other.scope[key] = 'other';
    f.setCurrent(other);
    await assert.rejects(f.registry.executeModel('read', { title: '합성' }, f.context));
  }
  f.setCurrent({ ...f.context, connectionId: 'other' });
  await assert.rejects(f.registry.executeModel('read', { title: '합성' }, f.context));
  f.setCurrent(f.context);
  f.deny();
  assert.deepEqual(f.registry.listForModel(f.context), []);
  await assert.rejects(f.registry.executeModel('read', { title: '합성' }, f.context));
});

test('MCP의 JSON Schema 2020-12와 기존 draft-07을 각 표준으로 엄격히 검증한다', async () => {
  const f = fixture();
  f.registry.register({ ...f.tool, name: 'modern', inputSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object',
    $defs: { title: { type: 'string', minLength: 1 } },
    properties: { title: { $ref: '#/$defs/title' } }, required: ['title'], unevaluatedProperties: false,
  } });
  f.registry.register({ ...f.tool, name: 'legacy', inputSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#', type: 'object',
    properties: { values: { type: 'array', items: [{ type: 'string' }], minItems: 1, maxItems: 1, additionalItems: false } },
    required: ['values'], additionalProperties: false,
  } });
  await f.registry.executeModel('modern', { title: '합성' }, f.context);
  await f.registry.executeModel('legacy', { values: ['합성'] }, f.context);
  for (const input of [{}, { title: '' }, { title: '합성', approved: true }]) {
    await assert.rejects(f.registry.executeModel('modern', input, f.context), /입력/);
  }
  await assert.rejects(f.registry.executeModel('legacy', { values: [1] }, f.context), /입력/);
  assert.equal(f.calls.length, 2);
});

test('승인은 정확한 입력·문맥·해시·기준 판에 결속되고 일회성으로 만료한다', async () => {
  const f = fixture();
  const user = { ...f.context, actor: 'user' };
  const input = { title: '합성' };
  const grant = () => f.approvals.issue('apply', input, user, 'normalized-hash', 'revision-1');
  await assert.rejects(f.registry.executeUser('apply', input, user, { approvalId: 'forged', contentHash: 'x', baseRevisionId: 'y' }));
  await assert.rejects(f.registry.executeUser('apply', { title: '변경' }, user, grant()));
  await assert.rejects(f.registry.executeUser('apply', input, user, { ...grant(), contentHash: 'forged' }));
  await assert.rejects(f.registry.executeUser('apply', input, user, { ...grant(), baseRevisionId: 'other' }));
  const other = { ...user, scope: { ...user.scope, branchId: 'other' } };
  f.setCurrent(other);
  await assert.rejects(f.registry.executeUser('apply', input, other, grant()));
  f.setCurrent(user);
  const expired = grant();
  f.advance();
  await assert.rejects(f.registry.executeUser('apply', input, user, expired));
  const valid = grant();
  await f.registry.executeUser('apply', input, user, valid);
  await assert.rejects(f.registry.executeUser('apply', input, user, valid));
  assert.equal(f.calls.length, 1);
});

test('도구 정의와 모델 목록 변경으로 등록 정책과 스키마를 바꾸지 못한다', async () => {
  const f = fixture();
  f.tool.modes.length = 0;
  f.tool.inputSchema.required = [];
  const listing = f.registry.listForModel(f.context);
  listing[0].inputSchema.required = [];
  await assert.rejects(f.registry.executeModel('read', {}, f.context));
  await f.registry.executeModel('read', { title: '합성' }, f.context);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(f.registry.executeModel('read', { title: '합성' }, f.context, { signal: controller.signal }));
  assert.equal(f.calls.length, 1);
});
