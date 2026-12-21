import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createFixture, code, approveChange } from './support.mjs';

async function fixture(t, options) { const f = await createFixture(options); t.after(f.close); return f; }

test('첫 실행부터 OAuth·숲 선택·키 발급·실제 동기화·근거 대화까지 연결하고 비밀은 화면에서 제외한다', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.application.getState()).wikiStatus, 'disconnected');
  await f.connect();
  const state = await f.application.getState();
  assert.equal(state.wikiStatus, 'connected'); assert.equal(state.sync.processed, 2); assert.equal(state.sync.total, 2);
  assert.equal(state.sync.available, true); assert.equal(f.server.state.keys, 1);
  f.provider.toolsNext = [{ name: 'search_world', arguments: { query: '합성 주인공' } }];
  await f.application.services.sendMessage({ scope: state.scope, text: '합성 주인공' });
  const messages = await f.memory.listMessages(state.scope, 100);
  assert.equal(messages.length, 2); assert.equal(messages[1].evidence[0].source.revisionId, '11');
  assert.match(messages[1].evidence[0].excerpt, /synthetic-citation/);
  assert.equal(f.provider.calls.filter(([name]) => name === 'start').length, 1);
  const shown = JSON.stringify(await f.application.getState());
  assert.equal(shown.includes(`wkm_${'s'.repeat(43)}`), false); assert.equal(shown.includes('code_verifier'), false);
  assert.equal(f.server.state.authRequests[0].resource, `${f.server.origin}/api/mcp`);
  assert.ok(f.server.state.authRequests[0].code_verifier.length >= 43);
  const saved = await readFile(join(f.directory, 'preferences.json'), 'utf8');
  assert.equal(saved.includes(`wks_${'s'.repeat(43)}`), false);
  await f.application.openEvidence(messages[1].id, 0, true); assert.match(f.opened.at(-1), /\/document\/1\/version\/11$/);
  await f.application.openEvidence(messages[1].id, 0, false); assert.match(f.opened.at(-1), /\/document\/1$/);
});

test('설정놀이는 정사 검색만 제공하고 기억·가지·문서 변경 권한을 분리한다', async (t) => {
  const f = await fixture(t); await f.connect();
  const normal = (await f.application.getState()).scope;
  await f.application.services.sendMessage({ scope: normal, text: '일반 결정' });
  const user = (await f.memory.listMessages(normal, 100))[0];
  await f.application.remember({ messageId: user.id, kind: 'decision', text: '원래 세계의 결정' });
  await f.application.newConversation('play'); const play = (await f.application.getState()).scope;
  assert.notEqual(play.branchId, normal.branchId);
  await f.application.services.sendMessage({ scope: play, text: '비정사 후보' });
  const started = f.provider.calls.filter(([name]) => name === 'start').at(-1)[1];
  assert.deepEqual(started.tools.map((tool) => tool.name), ['search_world', 'list_documents', 'read_document', 'get_documents', 'get_linked_documents', 'get_memories', 'read_tool_result']);
  const ctx = { connectionId: f.application.connection.connectionId, scope: play, actor: 'model' };
  const found = await f.application.world.registry().executeModel('search_world', { query: '비정사 후보' }, ctx);
  assert.equal(found.results.length, 0); assert.equal(JSON.stringify(found).includes('비정사 전용 가정'), false);
  await assert.rejects(f.application.world.registry().executeModel('propose_document_change', {}, ctx));
  await assert.rejects(f.application.world.registry().executeUser('apply_document_change', {}, { ...ctx, actor: 'user' }));
  const playMessage = (await f.memory.listMessages(play, 100))[0];
  await f.application.remember({ messageId: playMessage.id, kind: 'decision', text: '놀이 가정' });
  assert.equal((await f.memory.getCurrent(play))[0].status, 'unresolved'); assert.equal((await f.memory.getCurrent(play))[0].kind, 'play-assumption');
  assert.equal((await f.memory.getCurrent(normal))[0].text, '원래 세계의 결정');
  const calls = f.server.state.calls.length;
  await f.application.startDraft(playMessage.id); const transferred = await f.application.getState();
  assert.equal(transferred.scope.modeId, 'normal'); assert.equal(transferred.draft.body, '비정사 후보');
  assert.equal(transferred.comparison, null); assert.equal(f.server.state.calls.length, calls);
  assert.equal((await f.memory.getCurrent(transferred.scope)).length, 0);
});

test('서버 정규화 비교→웹 승인→동일 요청 등록과 실제 판 확인, 적용 도구는 모델에 노출하지 않는다', async (t) => {
  const f = await fixture(t); await f.connect();
  await f.application.startDraft(); await f.application.propose({ ...(await f.application.getState()).draft, title: '합성 문서', body: '합성 초안' });
  const state = await f.application.getState(); const item = state.comparison;
  assert.match(item.after.body, /서버 정규화/);
  const names = f.application.world.registry().listForModel({ connectionId: f.application.connection.connectionId, scope: state.scope, actor: 'model' }).map((tool) => tool.name);
  assert.equal(names.includes('apply_document_change'), false);
  await assert.rejects(f.application.approve({ ...item, after: { ...item.after, body: '위조' } }));
  const pending = f.application.approve(item);
  await new Promise((done) => {
    const off = f.application.onState((state) => { if (state.awaitingWeb) { off(); done(); } });
  });
  assert.equal((await f.application.getState()).awaitingWeb, true);
  await f.application.confirmWeb(); assert.equal((await f.application.getState()).awaitingWeb, true);
  f.server.state.views.get(item.id).status = 'APPROVED';
  await f.application.confirmWeb(); const result = await pending;
  assert.equal(result.status, 'applied'); assert.equal(result.revisionId, '99'); assert.match(result.canonResult, /정사 반영/);
  const applies = f.server.state.calls.filter((call) => call.name === 'apply_document_change');
  assert.equal(applies.length, 2); assert.equal(applies[0].arguments.requestId, applies[1].arguments.requestId);
  await f.application.openResult(); assert.match(f.opened.at(-1), /\/document\/10$/);
  await f.application.services.sendMessage({ scope: state.scope, text: '방금 등록한 결과는?' });
  assert.match(f.provider.calls.filter(([name]) => name === 'respond').at(-1)[1].text, /"status":"APPLIED"/);
  assert.equal(f.application.changes.needsReview, false);
});

test('기준 판 변경·거절·전송 응답 유실은 별도 결과로 처리하고 자동 재적용하지 않는다', async (t) => {
  for (const scenario of ['STALE', 'REJECTED', 'lost', 'unconfirmed']) {
    const f = await fixture(t); await f.connect();
    await f.application.startDraft(); await f.application.propose({ ...(await f.application.getState()).draft, title: '합성', body: '원문' });
    const item = (await f.application.getState()).comparison;
    if (scenario === 'lost' || scenario === 'unconfirmed') {
      if (scenario === 'lost') f.server.state.views.get(item.id).status = 'APPROVED';
      f.server.state.applyLost = true;
    }
    else f.server.state.nextStatus = scenario;
    const result = await f.application.approve(item);
    assert.equal(result.status, { STALE: 'conflict', REJECTED: 'forbidden', lost: 'applied', unconfirmed: 'unknown' }[scenario]);
    assert.ok(f.server.state.calls.filter((call) => call.name === 'apply_document_change').length <= 1);
  }
});

test('모드 전환은 진행 중 차례와 웹 승인 대기를 끝내며 이전 응답·승인을 재사용하지 않는다', async (t) => {
  const f = await fixture(t); await f.connect(); const normal = (await f.application.getState()).scope;
  f.provider.slow = true;
  const started = new Promise((done) => { f.provider.started = done; });
  const sending = f.application.services.sendMessage({ scope: normal, text: '합성 주인공' });
  await started; await f.application.newConversation('play'); await sending;
  const play = (await f.application.getState()).scope;
  assert.equal((await f.memory.listMessages(play, 100)).length, 0);
  assert.match((await f.memory.listMessages(normal, 100)).at(-1).text, /응답 중단/);
  f.provider.slow = false; await f.application.newConversation('normal');
  await f.application.startDraft(); await f.application.propose({ ...(await f.application.getState()).draft, title: '합성', body: '승인 전' });
  const pending = f.application.approve((await f.application.getState()).comparison);
  await new Promise((done) => { const off = f.application.onState((state) => { if (state.awaitingWeb) { off(); done(); } }); });
  await f.application.newConversation('play'); assert.equal((await pending).status, 'unknown');
  const applies = f.server.state.calls.filter((call) => call.name === 'apply_document_change').length;
  await f.application.confirmWeb(); assert.equal(f.server.state.calls.filter((call) => call.name === 'apply_document_change').length, applies);
});

test('잘못된 위키 포함 관계·문법 오류·위조 초안 기준을 거절한다', async (t) => {
  const f = await fixture(t); await f.connect();
  await assert.rejects(f.application.selectWorld('1', '3'), /포함/);
  await f.application.newConversation('normal'); await f.application.startDraft();
  f.server.state.syntaxValid = false;
  await assert.rejects(f.application.propose({ ...(await f.application.getState()).draft, title: '합성', body: '오류' }), /문법/);
  assert.equal(f.server.state.calls.some((call) => call.name === 'propose_document_change'), false);
  await assert.rejects(f.application.propose({ ...(await f.application.getState()).draft, documentId: '1', baseRevisionId: '11', title: '위조', body: '본문' }));
});

test('동기화 키 발급의 패스·연결 수 오류를 구분하고 서버 오류 원문은 노출하지 않는다', async (t) => {
  for (const [message, codeValue] of [['개인 패스가 필요합니다.', 'pass-required'], ['동기화 연결은 최대 5개입니다.', 'connection-limit']]) {
    const f = await fixture(t); await f.application.connectWiki(f.server.origin); await f.application.selectWorld('1', '1');
    f.server.state.keyFailure = message;
    await assert.rejects(f.application.synchronize(), (error) => error.code === codeValue);
  }
  assert.throws(() => code.serverOrigin('http://evil.example'), /HTTPS/);
  for (const local of ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000']) {
    assert.equal(code.serverOrigin(local), local);
    assert.equal(code.webLink(local, '/wiki/1/document/2'), `${local}/wiki/1/document/2`);
  }
  for (const invalid of ['http://localhost.evil.example', 'http://192.168.0.1', 'http://user@localhost:3000',
    'http://localhost:3000/path', 'http://localhost:3000?secret=1', 'http://localhost:3000#fragment']) {
    assert.throws(() => code.serverOrigin(invalid));
  }
  assert.throws(() => code.webLink('https://wiki.example', 'https://other.example/wiki/1'), /현재 위키림/);
  assert.throws(() => code.webLink('https://wiki.example', 'file:///C:/secret'), /현재 위키림/);
});

test('재시작·연결 해제 뒤 기존 로컬 대화와 기억을 열며 새 로그인은 계정 범위를 재사용하지 않는다', async (t) => {
  const f = await fixture(t); await f.connect(); const first = (await f.application.getState()).scope;
  await f.application.services.sendMessage({ scope: first, text: '저장할 대화' });
  await f.application.disconnectWiki();
  assert.equal(f.secrets.values.size, 0);
  await f.application.selectConversation(first.conversationId);
  assert.equal((await f.application.services.listMessages(first, 100)).length, 2);
  await f.application.close();
  const restarted = new code.WikirimApplication(f.options); f.application = restarted; await restarted.initialize();
  await restarted.selectConversation(first.conversationId); assert.equal((await restarted.services.listMessages(first, 100)).length, 2);
  await restarted.connectWiki(f.server.origin); await restarted.selectWorld('1', '1');
  assert.notEqual((await restarted.getState()).source.accountId, first.source.accountId);
  await restarted.close();
});

test('동시에 동기화 키를 요청해도 한 번만 발급하고 대상 변경 뒤 초안과 문법 버전을 보존한다', async (t) => {
  const f = await fixture(t); await f.application.connectWiki(f.server.origin); await f.application.selectWorld('1', '1');
  const source = (await f.application.getState()).source;
  const tokens = await Promise.all([f.application.connection.syncToken(source), f.application.connection.syncToken(source)]);
  assert.equal(tokens[0], tokens[1]); assert.equal(f.server.state.keys, 1);
  await f.application.synchronize(); await f.application.newConversation('normal'); await f.application.startDraft();
  await f.application.editTarget('1', '사용자가 쓴 초안');
  const draft = (await f.application.getState()).draft;
  assert.equal(draft.body, '사용자가 쓴 초안'); assert.equal(draft.syntaxVersion, 2); assert.equal(draft.baseRevisionId, '11');
  await f.application.propose(draft); await f.application.revise();
  assert.equal((await f.application.getState()).draft.syntaxVersion, 2);
});

test('승인 버튼 중복 요청과 상태 조회 중 전환은 적용을 만들지 않는다', async (t) => {
  const f = await fixture(t); await f.connect();
  await f.application.startDraft(); await f.application.propose({ ...(await f.application.getState()).draft, title: '합성', body: '초안' });
  let release, enter;
  const entered = new Promise((done) => { enter = done; });
  const promise = new Promise((done) => { release = done; });
  f.server.state.gate = { name: 'get_document_change', promise, enter, used: false };
  const item = (await f.application.getState()).comparison;
  const pending = f.application.approve(item); await entered;
  await assert.rejects(f.application.approve(item), /이미/);
  await f.application.newConversation('play'); release();
  assert.equal((await pending).status, 'unknown');
  assert.equal(f.server.state.calls.some((call) => call.name === 'apply_document_change'), false);
});

test('실제 등록 HTTP 권한 상실은 결과 불명과 구별한다', async (t) => {
  const f = await fixture(t); await f.connect();
  await f.application.startDraft(); await f.application.propose({ ...(await f.application.getState()).draft, title: '합성', body: '초안' });
  f.server.state.mcpForbidden = 'apply_document_change';
  assert.equal((await f.application.approve((await f.application.getState()).comparison)).status, 'forbidden');
});

test('로그인 취소 뒤 콜백과 키가 남지 않고 로컬 설정은 계속 열린다', async (t) => {
  const f = await fixture(t, { autoLogin: false });
  await f.application.connectWiki(f.server.origin);
  assert.equal((await f.application.getState()).wikiStatus, 'authorizing');
  const login = new URL(f.opened.at(-1));
  await f.application.cancelWiki();
  assert.equal((await f.application.getState()).wikiStatus, 'disconnected');
  await assert.rejects(fetch(login.searchParams.get('redirect_uri')));
  assert.equal(f.secrets.values.size, 0);
});

test('취소한 로그인의 늦은 응답이 새 로그인 콜백을 닫거나 키를 덮어쓰지 않는다', async (t) => {
  let release, enter, first = true;
  const entered = new Promise((done) => { enter = done; });
  const gate = new Promise((done) => { release = done; });
  const f = await fixture(t, { autoLogin: false, wikiFetch: async (url, init) => {
    if (String(url).endsWith('/api/oauth/token') && first) {
      first = false; enter(); await gate;
      return fetch(url, { ...init, signal: undefined });
    }
    return fetch(url, init);
  } });
  const callback = (url) => {
    const login = new URL(url); const target = new URL(login.searchParams.get('redirect_uri'));
    target.searchParams.set('code', 'synthetic-code'); target.searchParams.set('state', login.searchParams.get('state')); return target;
  };
  await f.application.connectWiki(f.server.origin);
  const old = fetch(callback(f.opened.at(-1))); await entered;
  await f.application.cancelWiki(); await f.application.connectWiki(f.server.origin);
  const current = callback(f.opened.at(-1)); release(); await old;
  assert.equal((await fetch(current)).status, 200);
  assert.equal((await f.application.getState()).wikiStatus, 'connected');
  assert.equal(f.secrets.values.size, 1);
});

test('최근 200개 밖의 기억 원본도 같은 대화 장부에서 연다', async (t) => {
  const f = await fixture(t); await f.connect(); const scope = (await f.application.getState()).scope;
  const first = { id: 'old-source', scope, role: 'user', text: '원래 결정의 발화', evidence: [], createdAt: new Date().toISOString() };
  await f.memory.appendMessage(first);
  await f.application.remember({ messageId: first.id, kind: 'decision', text: '오래된 결정' });
  for (let i = 0; i < 205; i++) await f.memory.appendMessage({ ...first, id: `synthetic-${i}`, text: `합성 뒤 발화 ${i}` });
  assert.equal((await f.application.readMessage(first.id)).text, first.text);
  await f.application.newConversation('play'); assert.equal(await f.application.readMessage(first.id), null);
});

test('공식 대화에서 AI 답변을 이어가며 같은 자료의 동기화 뒤에도 과거 답변을 다시 주입하지 않는다', async (t) => {
  const f = await fixture(t); await f.connect(); const scope = (await f.application.getState()).scope;
  await f.application.services.sendMessage({ scope, text: '합성 주인공' });
  await f.application.services.sendMessage({ scope, text: '앞서 한 답변을 이어서 설명해줘' });
  assert.equal(f.provider.calls.filter(([name]) => name === 'respond').at(-1)[1].text, '앞서 한 답변을 이어서 설명해줘');
  f.advance(); await f.application.synchronize();
  await f.application.services.sendMessage({ scope, text: '현재 자료로 다시 설명해줘' });
  assert.equal(f.provider.calls.filter(([name]) => name === 'respond').at(-1)[1].text.includes('이전 AI 답변:'), false);
  assert.equal(f.provider.calls.filter(([name]) => name === 'start').length, 1);
});

test('연결 해제 뒤 도착한 이전 모델 목록이 로그인 상태를 덮어쓰지 않는다', async (t) => {
  const f = await fixture(t);
  let release, enter;
  const entered = new Promise((done) => { enter = done; });
  const gate = new Promise((done) => { release = done; });
  f.provider.listModels = async () => { enter(); await gate; return [{ id: 'stale-model', name: '이전 연결 모델' }]; };
  f.provider.setAuth({ status: 'signed-in', accountLabel: '합성 ChatGPT 계정' }); await entered;
  await f.application.logoutAi(); release(); await new Promise(setImmediate);
  const state = await f.application.getState(); assert.equal(state.auth.status, 'signed-out'); assert.deepEqual(state.models, []);
});

for (const mode of ['normal', 'play']) test(`${mode}: 추가 검색 근거를 답변과 기억에 보존하고 자료 제외 뒤 기억을 회수한다`, async (t) => {
  const f = await fixture(t); await f.connect();
  if (mode === 'play') await f.application.newConversation(mode);
  const scope = (await f.application.getState()).scope;
  const events = []; f.application.services.onMessage((message) => events.push(structuredClone(message)));
  f.provider.toolsNext = [
    { name: 'search_world', arguments: { query: '합성 주인공' } },
    { name: 'search_world', arguments: { query: '합성 주인공' } },
  ];
  await f.application.services.sendMessage({ scope, text: mode === 'normal' ? '비정사 후보' : '추가 자료를 찾아줘' });
  const reply = (await f.memory.listMessages(scope, 100)).at(-1);
  assert.deepEqual(reply.evidence.map((item) => item.source.documentId).sort(), ['1']);
  const added = reply.evidence.find((item) => item.source.documentId === '1');
  const document = (await f.sync.getDocuments(scope.source)).find((item) => item.source.documentId === '1');
  assert.deepEqual(added.source, document.source);
  assert.match(added.excerpt, /synthetic-citation-1/);
  assert.equal(added.url, `${f.server.origin}/wiki/1/document/1`);
  assert.ok(Number.isFinite(Date.parse(added.syncedAt)));
  assert.ok(events.some((message) => message.id === reply.id && message.evidence.some((item) => item.source.documentId === '1')));
  await f.application.remember({ messageId: reply.id, kind: 'open-setting', text: '추가 검색에 의존한 합성 기억' });
  const [memory] = await f.memory.getCurrent(scope);
  assert.equal(memory.status, 'unresolved');
  assert.ok(memory.sources.some((source) => source.documentId === '1'));
  f.server.state.excludedIds = [1]; f.advance(); await f.application.synchronize();
  assert.equal((await f.sync.getDocuments(scope.source)).some((item) => item.source.documentId === '1'), false);
  assert.deepEqual(await f.memory.getCurrent(scope), []);
  f.provider.toolsNext = [];
  await f.application.services.sendMessage({ scope, text: '현재 자료로 이어가줘' });
  const next = f.provider.calls.filter(([name]) => name === 'respond').at(-1)[1];
  assert.equal(next.text.includes(memory.text), false);
  assert.equal((await f.memory.listEvents(scope)).length, 1);
  assert.deepEqual((await f.application.readMessage(reply.id)).evidence, reply.evidence);
});

test('기존 대화 선택 직후 연결을 준비해 기존 문서의 최신 원문으로 편집을 시작한다', async (t) => {
  const f = await fixture(t); await f.connect(); const scope = (await f.application.getState()).scope;
  await f.application.selectConversation(scope.conversationId);
  await f.application.startDraft(); await f.application.editTarget('1');
  const draft = (await f.application.getState()).draft;
  assert.equal(draft.documentId, '1'); assert.equal(draft.baseRevisionId, '11');
  assert.equal(draft.title, '합성 주인공'); assert.equal(draft.body, '합성 편집 원문'); assert.equal(draft.syntaxVersion, 2);
  await f.application.propose({ ...draft, body: '기존 대화에서 수정한 합성 원문' });
  const item = (await f.application.getState()).comparison;
  assert.equal(item.documentId, '1'); assert.equal(item.baseRevisionId, '11');
  assert.match(item.after.body, /기존 대화에서 수정한 합성 원문/);
  await f.application.logoutAi(); await f.application.selectConversation(scope.conversationId);
  await f.application.startDraft(); await f.application.editTarget('1');
  const manual = await f.application.getState();
  assert.equal(manual.auth.status, 'signed-out'); assert.equal(manual.draft.baseRevisionId, '11');
  await f.application.propose({ ...manual.draft, body: 'ChatGPT 연결 없이 작성한 합성 원문' });
  assert.match((await f.application.getState()).comparison.after.body, /ChatGPT 연결 없이 작성한 합성 원문/);
});

test('큰 원격 원문은 거절하지 않고 출처를 보존해 나눠 읽는다', async (t) => {
  const f = await fixture(t); await f.connect(); const scope = (await f.application.getState()).scope;
  f.server.state.sourceResult = { wikiId: 1, documentId: 1, revisionId: 11, title: '합성 주인공', content: '가'.repeat(20000), syntaxVersion: 2 };
  f.provider.toolsNext = [{ name: 'get_document_source', arguments: { documentId: 1 } }];
  await f.application.services.sendMessage({ scope, text: '원문을 읽어줘' });
  const result = f.provider.calls.find(([name]) => name === 'tool-result')[1].result;
  assert.equal(typeof result.resultId, 'string'); assert.equal(result.error, undefined); assert.ok(result.nextOffset > 0);
  assert.deepEqual((await f.memory.listMessages(scope, 100)).at(-1).evidence.map((item) => item.source.documentId), ['1']);
});

test('최초 검색 밖의 원문 조회 근거를 답변과 기억에 보존하고 문서 제외 뒤 다음 제공자 요청에서 회수한다', async (t) => {
  const f = await fixture(t); await f.connect(); const scope = (await f.application.getState()).scope;
  const events = []; f.application.services.onMessage((message) => events.push(structuredClone(message)));
  f.provider.toolsNext = Array.from({ length: 2 }, () => ({ name: 'get_document_source', arguments: { wikiId: 99, documentId: 1 } }));
  await f.application.services.sendMessage({ scope, text: '비정사 후보' });
  const reply = (await f.memory.listMessages(scope, 100)).at(-1);
  const document = (await f.sync.getDocuments(scope.source)).find((item) => item.source.documentId === '1');
  assert.equal(f.provider.calls.find(([name]) => name === 'tool-result')[1].result.structuredContent.content, '합성 편집 원문');
  assert.ok(f.server.state.calls.filter((call) => call.name === 'get_document_source').every((call) => call.arguments.wikiId === 1));
  const text = '원문 조회에서 얻은 합성 기억';
  await f.application.remember({ messageId: reply.id, kind: 'open-setting', text });
  const [memory] = await f.memory.getCurrent(scope);
  f.provider.toolsNext = [];
  await f.application.services.sendMessage({ scope, text: '저장한 기억으로 이어가줘' });
  assert.ok(f.provider.calls.filter(([name]) => name === 'respond').at(-1)[1].text.includes(text));
  f.server.state.excludedIds = [1]; f.advance(); await f.application.synchronize();
  assert.deepEqual((await f.sync.getDocuments(scope.source)).map((item) => item.source.documentId), ['2']);
  assert.deepEqual(await f.memory.getCurrent(scope), []);
  await f.application.services.sendMessage({ scope, text: '현재 자료로 다시 이어가줘' });
  const next = f.provider.calls.filter(([name]) => name === 'respond').at(-1)[1].text;
  assert.equal(next.includes(text), false); assert.equal(next.includes('합성 편집 원문'), false);
  assert.equal(next.includes('이전 AI 답변:'), false);
  assert.deepEqual(await f.memory.listEvents(scope), [memory]);
  assert.deepEqual((await f.application.readMessage(reply.id)).evidence, reply.evidence);
  assert.deepEqual(reply.evidence.map((item) => item.source.documentId).sort(), ['1']);
  const added = reply.evidence.find((item) => item.source.documentId === '1');
  assert.deepEqual(added.source, document.source);
  assert.equal(added.excerpt, '인용: synthetic-citation-1\n합성 편집 원문');
  assert.equal(added.url, `${f.server.origin}/wiki/1/document/1`);
  assert.ok(Number.isFinite(Date.parse(added.syncedAt)));
  assert.ok(events.some((message) => message.id === reply.id && message.evidence.some((item) => item.source.documentId === '1')));
  assert.ok(memory.sources.some((source) => source.documentId === '1'));
  await f.application.openEvidence(reply.id, reply.evidence.indexOf(added), true);
  assert.match(f.opened.at(-1), /\/document\/1\/version\/11$/);
});

for (const [reason, result] of [
  ['현재 자료 밖의 문서', { documentId: 3 }], ['다른 판', { revisionId: 99 }], ['다른 조회 위키', { wikiId: 2 }],
  ['조회 실패', { revisionId: null }],
]) test(`원문 조회: ${reason}의 본문과 근거를 모델에 전달하지 않는다`, async (t) => {
  const f = await fixture(t); await f.connect(); const scope = (await f.application.getState()).scope;
  f.server.state.sourceResult = { wikiId: 1, documentId: 1, revisionId: 11, title: '합성 주인공', content: '보내지 않을 합성 원문', syntaxVersion: 2, ...result };
  f.provider.toolsNext = [{ name: 'get_document_source', arguments: { documentId: 1 } }];
  await f.application.services.sendMessage({ scope, text: '비정사 후보' });
  const reply = (await f.memory.listMessages(scope, 100)).at(-1);
  assert.deepEqual(reply.evidence.map((item) => item.source.documentId), []);
  const submitted = f.provider.calls.find(([name]) => name === 'tool-result')[1].result;
  assert.equal(typeof submitted.error, 'string'); assert.equal('structuredContent' in submitted, false);
});

for (const name of ['get_document_change', 'propose_document_change', 'propose_document_revert']) test(`${name}: 변경 전 본문의 출처도 문서 제외와 함께 회수한다`, async (t) => {
  const f = await fixture(t); await f.connect(); const scope = (await f.application.getState()).scope;
  await f.application.startDraft(); await f.application.editTarget('1');
  await f.application.propose({ ...(await f.application.getState()).draft, body: '합성 변경 제안' });
  const changeId = (await f.application.getState()).comparison.id;
  let baseRevisionId = 11;
  let excerpt = '합성 편집 원문';
  if (name === 'propose_document_revert') {
    const result = await approveChange(f); baseRevisionId = Number(result.revisionId);
    f.advance(); await f.application.synchronize();
    excerpt = '합성 변경 제안\n서버 정규화';
  }
  const args = name === 'propose_document_change'
    ? { kind: 'UPDATE', documentId: 1, baseRevisionId, title: '합성 주인공', content: '합성 제안', syntaxVersion: 2, requestId: 'synthetic-proposal' }
    : name === 'propose_document_revert' ? { changeId, baseRevisionId, requestId: 'synthetic-source-revert' } : { changeId };
  f.provider.toolsNext = [{ name, arguments: args }];
  await f.application.services.sendMessage({ scope, text: '비정사 후보' });
  const reply = (await f.memory.listMessages(scope, 100)).at(-1);
  await f.application.remember({ messageId: reply.id, kind: 'open-setting', text: '변경 전 원문에 의존한 합성 기억' });
  assert.equal((await f.memory.getCurrent(scope)).length, 1);
  f.server.state.excludedIds = [1]; f.advance(); await f.application.synchronize();
  assert.deepEqual(await f.memory.getCurrent(scope), []);
  assert.deepEqual(reply.evidence.map((item) => item.source.documentId).sort(), ['1']);
  const source = reply.evidence.find((item) => item.source.documentId === '1');
  assert.equal(source.source.revisionId, String(baseRevisionId));
  assert.equal(source.excerpt, `인용: synthetic-citation-1\n${excerpt}`);
});

test('새 문서 변경안의 제안과 조회는 공식 원문 출처를 만들지 않는다', async (t) => {
  const f = await fixture(t); await f.connect(); const scope = (await f.application.getState()).scope;
  f.provider.toolsNext = [{ name: 'propose_document_change', arguments: { kind: 'CREATE', title: '합성 새 문서', content: '새로 쓴 합성 본문', syntaxVersion: 3 } }];
  await f.application.services.sendMessage({ scope, text: '일치하는 자료 없는 질문' });
  const view = f.provider.calls.find(([name]) => name === 'tool-result')[1].result.structuredContent;
  assert.equal(view.documentId, null); assert.equal(view.after.content, '새로 쓴 합성 본문\n서버 정규화');
  f.provider.toolsNext = [{ name: 'get_document_change', arguments: { changeId: view.id } }];
  await f.application.services.sendMessage({ scope, text: '새 변경안을 확인해줘' });
  assert.equal(f.provider.calls.filter(([name]) => name === 'tool-result').at(-1)[1].result.structuredContent.id, view.id);
  assert.deepEqual((await f.memory.listMessages(scope, 100)).filter((message) => message.role === 'assistant').flatMap((message) => message.evidence), []);
});

test('설치 틀과 원문 검사는 현재 조회 위키만 사용한다', async t => {
  const f = await fixture(t); await f.connect();
  const scope = (await f.application.getState()).scope;
  const ctx = { connectionId: f.application.connection.connectionId, scope, actor: 'model' };
  for (const name of ['preview_document', 'validate_references', 'list_templates']) {
    const result = await f.application.world.registry().executeModel(name, { wikiId: 999 }, ctx);
    assert.equal(String(result.structuredContent.wikiId), scope.source.viewId);
  }
});

test('웹에서 데스크톱의 구역 조사에 이어 같은 모델 대화로 초안을 제안하며 승인을 분리한다', async t => {
  const f = await fixture(t); await f.connect();
  const { scope } = await f.application.getState();
  f.provider.toolsNext = [{ name: 'get_document_section', arguments: { wikiId: 999, documentId: 1 } }];
  await f.application.services.sendMessage({ scope, text: '구역 조사' });
  const messages = await f.memory.listMessages(scope, 12);
  assert.equal(messages[1].evidence[0].source.revisionId, '11');
  assert.equal(f.server.state.calls.find(c => c.name === 'get_document_section').arguments.wikiId, Number(scope.source.viewId));
  const calls = [];
  const original = f.application.connection.request.bind(f.application.connection);
  f.application.connection.request = async (path, method, body, scopes) => {
    if (!path.startsWith('/api/mcp/conversation/')) return original(path, method, body, scopes);
    calls.push(body);
    return { watching: true, command: { id: 'web-turn', text: '그걸 토대로 초안 작성' } };
  };
  f.provider.toolsNext = [{ name: 'preview_document', arguments: { content: '초안' } },
    { name: 'propose_document_change', arguments: { kind: 'CREATE', title: '합성 새 문서', content: '초안', syntaxVersion: 3 } }];
  await f.application.toggleConversationLink();
  assert.match((await f.application.getState()).webCode, /^[a-f0-9]{32}$/);
  for (let i = 0; i < 160 && !calls[1]; i++) await new Promise(r => setTimeout(r, 40));
  assert.equal(calls[0].state, undefined);
  assert.equal(calls[1].ack, 'web-turn');
  assert.deepEqual(calls[1].state.messages.map(m => m.role), ['user','assistant','user','assistant']);
  assert.equal(calls[1].state.review, true);
  assert.equal(f.provider.calls.filter(([name]) => name === 'start').length, 1);
  assert.equal(f.server.state.calls.some(c => c.name === 'apply_document_change'), false);
  await f.application.newConversation('normal');
  assert.equal((await f.application.getState()).webCode, null);
  assert.equal(calls.at(-1).stop, true);
});

test('계정 대화는 웹과 동일한 대화 ID를 유지하며 기기 전용 모델이나 저장소로 복사하지 않는다',async t=>{
  const f=await fixture(t); await f.connect();
  const {source,scope}=await f.application.getState();
  const requests=[];
  f.application.connection.request=async (path,method,body,scopes)=>{
    requests.push({path,method,body,scopes});
    return {thread:{id:'server-thread'},turns:[]};
  };
  await f.application.sharedChat(source,{action:'read'});
  await f.application.sharedChat(source,{action:'send',threadId:'server-thread',text:'합성 질문'});
  assert.equal(requests[1].path,'/api/mcp/chat/'+source.viewId);
  assert.ok(requests[1].scopes.includes('wiki:chat'));
  assert.equal(requests[1].body.threadId,'server-thread');
  assert.equal((await f.memory.listMessages(scope,100)).length,0);
  assert.equal(f.provider.calls.filter(([name])=>name==='start').length,0);
  await assert.rejects(f.application.sharedChat({...source,viewId:'999'},{action:'read'}));
  await assert.rejects(f.application.sharedChat(source,{action:'approve'}));
  assert.equal(requests.length,2);
});

test('개인 모델 추론은 명시적으로 선택한 기기에서만 실행하고 서버에 키와 기기 설정을 보내지 않는다',async t=>{
  const f=await fixture(t); await f.connect();
  const {source}=await f.application.getState();
  const requests=[];
  const apiKey='sk-personal-fixture-key';
  const settings=await f.application.personalSettings(source,'save',apiKey);
  assert.equal(settings.api,true);
  assert(!JSON.stringify(settings).includes(apiKey));
  f.application.options.fetch=async(url,init)=>{
    assert.equal(url,'https://api.openai.com/v1/responses');
    assert.equal(init.headers.Authorization,'Bearer '+apiKey);
    return new Response('data: '+JSON.stringify({type:'response.completed',response:{status:'completed',output:[{type:'message',content:[{type:'output_text',text:'검증'}]}]}})+'\n\n');
  };
  f.application.connection.request=async (_path,_method,body)=>{
    requests.push(body);
    if(body.action==='deviceReply' && requests.filter(r=>r.action==='deviceReply').length===9)return {turns:[body.result]};
    return {device:{ticket:'test',messages:[],tools:[]}};
  };
  await assert.rejects(f.application.sharedChat(source,{action:'read'}));
  const result=await f.application.sharedChat(source,{action:'send',model:'device/openai',deviceModel:'example'});
  assert.equal(result.turns[0].message.content,'검증');
  assert.equal(result.turns[0].maxRounds,9);
  assert(!JSON.stringify(requests).includes(apiKey));
  assert(!JSON.stringify(requests).includes('deviceModel'));
  assert.equal((await f.application.personalSettings(source,'forget','')).api,false);
});
