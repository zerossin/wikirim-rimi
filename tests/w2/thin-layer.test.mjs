import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createFixture, code } from './support.mjs';

async function fixture(t) { const f = await createFixture(); t.after(f.close); await f.connect(); return f; }
const calls = (f, name) => f.provider.calls.filter(([kind]) => kind === name).map(([, value]) => value);
const send = (f, scope, text) => f.application.services.sendMessage({ scope, text });

test('공식 대화를 재사용·재시작 재개하고 최초 안내와 기억 변경분만 보낸다', async (t) => {
  const f = await fixture(t); const scope = (await f.application.getState()).scope;
  await f.application.world.selectMap(['1']);
  let searches = 0; const search = f.retrieval.search.bind(f.retrieval);
  f.retrieval.search = (...args) => { searches++; return search(...args); };
  await send(f, scope, '첫 질문'); await send(f, scope, '그대로 보낼 후속 질문');
  assert.equal(searches, 0); assert.equal(calls(f, 'start').length, 1);
  const first = calls(f, 'respond')[0]; const second = calls(f, 'respond')[1];
  assert.match(first.text, /세계관 정보/); assert.match(first.text, /coreDocuments/);
  assert.equal(first.text.includes('합성 주인공의 정사 설정입니다.'), false);
  assert.equal(second.text, '그대로 보낼 후속 질문'); assert.equal(first.conversationId, second.conversationId);
  const user = (await f.memory.listMessages(scope, 100))[0];
  await f.application.remember({ messageId: user.id, kind: 'preference', text: '독립 사용자 취향' });
  await send(f, scope, '기억 변경 직후'); assert.match(calls(f, 'respond').at(-1).text, /독립 사용자 취향/);
  await send(f, scope, '변경 없는 다음 질문'); assert.equal(calls(f, 'respond').at(-1).text, '변경 없는 다음 질문');
  await f.application.close();
  const restarted = new code.WikirimApplication({ ...f.options, preferences: new code.Preferences(join(f.directory, 'preferences.json')) });
  t.after(() => restarted.close()); f.application = restarted; await restarted.initialize();
  await send(f, scope, '재시작 뒤 질문');
  assert.equal(calls(f, 'start').length, 1); assert.deepEqual(calls(f, 'resume'), [first.conversationId]);
  assert.equal(calls(f, 'respond').at(-1).text, '재시작 뒤 질문');
});

test('긴 원문 전체와 12회를 넘는 도구, 문서 목록의 다음 쪽을 전달한다', async (t) => {
  const f = await fixture(t); const scope = (await f.application.getState()).scope;
  const original = '긴 합성 원문 😀'.repeat(4000) + '끝 표식';
  const doc = f.server.state.documents.get(1); doc.revisionId = 13; doc.content = original;
  f.advance(); await f.application.synchronize();
  f.provider.toolsNext = [
    ...Array.from({ length: 13 }, () => ({ name: 'search_world', arguments: { query: '합성 주인공' } })),
    ...Array.from({ length: Math.ceil(original.length / 8000) }, (_, index) => ({ name: 'read_document', arguments: { documentId: '1', offset: index * 8000, limit: 8000 } })),
    { name: 'list_documents', arguments: { limit: 1 } }, { name: 'list_documents', arguments: { offset: 1, limit: 1 } },
  ];
  await send(f, scope, '전체를 읽어줘');
  const results = calls(f, 'tool-result').map((call) => call.result);
  assert.equal(results.length, f.provider.toolsNext.length); assert.ok(results.length > 12);
  assert.ok(results.every((result) => !result.error));
  const parts = results.filter((result) => typeof result.content === 'string');
  // 실제 offset 경계를 따르는 모델과 같이 쪽을 합친다. 합성 원문은 8천 경계에서 쌍을 나누지 않는다.
  let rebuilt = ''; for (const part of parts) rebuilt = rebuilt.slice(0, part.offset) + part.content;
  assert.equal(rebuilt, original); assert.equal(parts.at(-1).nextOffset, null);
  assert.equal(results.at(-2).nextOffset, 1); assert.equal(results.at(-1).nextOffset, null);
});

for (const mode of ['normal', 'play']) for (const scenario of ['read-exclude', 'read-revision', 'search-exclude']) {
  test(`${mode}/${scenario}: 후속 답변 기억을 회수하고 독립 사용자 기억만 새 대화로 옮긴다`, async (t) => {
    const f = await fixture(t); if (mode === 'play') await f.application.newConversation(mode);
    const scope = (await f.application.getState()).scope;
    f.provider.toolsNext = [scenario.startsWith('search') ? { name: 'search_world', arguments: { query: '합성 주인공' } }
      : { name: 'read_document', arguments: { documentId: '1' } }];
    await send(f, scope, '자료를 읽어줘');
    const first = calls(f, 'respond')[0].conversationId;
    const user = (await f.memory.listMessages(scope, 100))[0];
    await f.application.remember({ messageId: user.id, kind: 'preference', text: '독립 사용자 기억' });
    f.provider.toolsNext = [];
    await send(f, scope, '방금 자료로 답해줘');
    const reused = (await f.memory.listMessages(scope, 100)).at(-1);
    assert.deepEqual(reused.evidence.map((item) => item.source.documentId), ['1']);
    const recalled = '회수 원문에 의존한 후속 기억';
    await f.application.remember({ messageId: reused.id, kind: 'open-setting', text: recalled });
    assert.equal((await f.memory.getCurrent(scope)).length, 2);
    if (scenario.endsWith('revision')) { const doc = f.server.state.documents.get(1); doc.revisionId = 13; doc.content = '새 판 본문'; }
    else f.server.state.excludedIds = [1];
    f.advance(); await f.application.synchronize();
    assert.deepEqual((await f.memory.getCurrent(scope)).map((event) => event.text), ['독립 사용자 기억']);
    await send(f, scope, '회수 뒤 질문');
    const after = calls(f, 'respond').at(-1);
    assert.notEqual(after.conversationId, first); assert.deepEqual(calls(f, 'delete'), [first]);
    assert.match(after.text, /독립 사용자 기억/); assert.match(after.text, /자료를 읽어줘/);
    assert.equal(after.text.includes(recalled), false); assert.equal(after.text.includes('합성 주인공의 정사 설정입니다.'), false);
    assert.equal(after.text.includes(reused.text), false); assert.equal((await f.memory.listEvents(scope)).length, 2);
  });
}

test('추론 기본값은 high 뒤와 모델 변경 뒤에도 서버 기본 강도를 명시한다', async (t) => {
  const f = await fixture(t); const scope = (await f.application.getState()).scope;
  await send(f, scope, '최초 기본값'); assert.equal(calls(f, 'respond').at(-1).effort, 'medium');
  await f.application.selectEffort('high'); await send(f, scope, '높게');
  await f.application.selectEffort(''); await send(f, scope, '기본값'); assert.equal(calls(f, 'respond').at(-1).effort, 'medium');
  f.provider.listModels = async () => [{ id: 'synthetic-model', name: '원래 모델', efforts: ['medium', 'high'], defaultEffort: 'medium' },
    { id: 'other', name: '다른 모델', efforts: ['low', 'high'], defaultEffort: 'low' }];
  await f.application.close();
  const restarted = new code.WikirimApplication(f.options); t.after(() => restarted.close()); f.application = restarted; await restarted.initialize();
  await send(f, scope, '재시작 기본값'); assert.equal(calls(f, 'respond').at(-1).effort, 'medium');
  await restarted.selectEffort('high'); await send(f, scope, '이전 모델에서 높게');
  await restarted.selectModel('other'); await restarted.selectEffort('');
  await send(f, scope, '다른 모델 기본값'); assert.equal(calls(f, 'respond').at(-1).effort, 'low'); assert.equal(calls(f, 'respond').at(-1).modelId, 'other');
});

test('취소를 무시하는 도구도 사용자 중단 뒤에는 결과를 보내지 않는다', async (t) => {
  const f = await fixture(t); const scope = (await f.application.getState()).scope;
  let entered; const started = new Promise((resolve) => { entered = resolve; });
  f.application.world.registry().register({ name: 'synthetic_wait', description: '합성 대기', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    modes: ['normal'], execution: 'model', approval: 'none', execute: async () => { entered(); return new Promise(() => {}); } });
  f.provider.toolsNext = [{ name: 'synthetic_wait', arguments: {} }];
  const responding = send(f, scope, '기다리는 도구'); await started;
  await f.application.chat.interrupt(); await responding;
  assert.equal(calls(f, 'tool-result').length, 0); assert.equal(f.application.chat.responding, false);
  assert.match((await f.memory.listMessages(scope, 100)).at(-1).text, /응답 중단/);
});

test('자료 권한 상실 중에는 과거 공식 대화로 새 입력을 보내지 않는다', async (t) => {
  const f = await fixture(t); const scope = (await f.application.getState()).scope;
  f.provider.toolsNext = [{ name: 'read_document', arguments: { documentId: '1' } }]; await send(f, scope, '권한 있는 조회');
  f.server.state.failSync = true; f.advance(); await f.application.synchronize();
  const before = calls(f, 'respond').length;
  await assert.rejects(send(f, scope, '권한 상실 뒤 질문')); assert.equal(calls(f, 'respond').length, before);
});
