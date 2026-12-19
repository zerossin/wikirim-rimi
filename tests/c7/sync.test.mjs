import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { openSqliteSyncEngine, openSqliteMemoryStore, openSqliteRetrievalService, SyncRequestError } from '@companion/core';
import { selectTests } from '../../scripts/run-tests.mjs';

const scope = { serverId: 'synthetic', accountId: 'a', rootId: 'r', viewId: 'v' };
const document = (id, version = 'opaque-not-a-hash', scoped = scope) => ({
  source: { scope: scoped, documentId: id, revisionId: 'rev', sourceViewId: 'canon', version },
  title: `합성 ${id}`, aliases: ['합성별명'], isEffectiveCanon: true,
  body: `syntheticcontent ${version}`, syntaxVersion: 'synthetic-1', outgoingLinks: [],
});
const manifest = (docs, overrides = {}) => ({
  status: 'complete', scope, etag: 'etag1', cursor: 'cursor1', entries: docs.map(({ body, syntaxVersion, outgoingLinks, ...entry }) => entry),
  metadata: { synthetic: true }, ...overrides,
});
const query = (text, scoped = scope, modeId = 'normal') => ({
  scope: { source: scoped, conversationId: 'synthetic-chat', modeId, branchId: 'main' }, text, canonOnly: false,
});

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'companion-c7-'));
  const path = join(directory, 'data.sqlite');
  let now = 1_000_000;
  const waits = [];
  const time = { now: () => now, wait: async (ms, signal) => { signal.throwIfAborted(); waits.push(ms); now += ms; } };
  const engines = [];
  const open = async (modeIds) => { const engine = await openSqliteSyncEngine(path, time, modeIds); engines.push(engine); return engine; };
  t.after(async () => {
    await Promise.allSettled(engines.map((engine) => engine.close()));
    await rm(directory, { recursive: true, force: true });
  });
  let docs = [document('one'), document('two')];
  let listing;
  const calls = [];
  const adapter = {
    id: 'synthetic', listScopes: async () => [scope],
    getManifest: async (scoped, etag) => { calls.push(['list', etag]); return listing ?? manifest(docs, { scope: scoped }); },
    getDocument: async (source) => { calls.push(['body', source.documentId, now]); return docs.find((doc) => doc.source.documentId === source.documentId); },
  };
  return { path, engine: await open(), open, adapter, calls, waits, time,
    advance: (ms = 900_000) => { now += ms; }, setDocs: (value) => { docs = value; }, setManifest: (value) => { listing = value; } };
}

test('완전 목록과 불투명 버전을 저장하고 250ms 순차 요청·900초 간격·304를 지킨다', async (t) => {
  const f = await fixture(t);
  const state = await f.engine.run(f.adapter, scope);
  assert.equal(state.status, 'complete');
  assert.equal(state.processed, 2);
  assert.equal(state.total, 2);
  assert.deepEqual(state.metadata, { synthetic: true });
  assert.deepEqual(f.waits, [250]);
  assert.equal((await f.engine.getDocuments(scope))[0].source.version, 'opaque-not-a-hash');
  await f.engine.run(f.adapter, scope);
  assert.equal(f.calls.length, 3);
  f.advance();
  f.setManifest({ status: 'not-modified', etag: 'etag1' });
  const unchanged = await f.engine.run(f.adapter, scope);
  assert.equal(unchanged.status, 'complete');
  assert.equal(unchanged.total, 2);
  assert.deepEqual(f.calls.at(-1), ['list', 'etag1']);
});

test('증분은 바뀐 문서만 요청하고 제목·별명·정사 메타데이터 변경도 반영한다', async (t) => {
  const f = await fixture(t);
  await f.engine.run(f.adapter, scope);
  f.advance();
  f.setDocs([document('one'), { ...document('two', 'v2'), title: '새 제목', aliases: [], isEffectiveCanon: false }]);
  const state = await f.engine.run(f.adapter, scope);
  assert.equal(state.status, 'complete');
  assert.deepEqual(f.calls.filter(([kind]) => kind === 'body').map((call) => call[1]), ['one', 'two', 'two']);
  assert.equal((await f.engine.getDocuments(scope))[1].title, '새 제목');
});

test('실패·재시작 뒤 부분 문서를 재사용하고 완료 커서는 마지막에만 확정한다', async (t) => {
  const f = await fixture(t);
  const fetch = f.adapter.getDocument;
  f.adapter.getDocument = async (source) => {
    if (source.documentId === 'two') throw new SyncRequestError(404);
    return fetch(source);
  };
  assert.equal((await f.engine.run(f.adapter, scope)).status, 'failed');
  assert.equal((await f.engine.getState(scope)).cursor, undefined);
  assert.equal((await f.engine.getDocuments(scope)).length, 1);
  await f.engine.close();
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { openSqliteSyncEngine } from '@companion/core';
    const engine = await openSqliteSyncEngine(process.argv[1]);
    const scope = JSON.parse(process.argv[2]);
    console.log(JSON.stringify({ state: await engine.getState(scope), docs: await engine.getDocuments(scope) }));
    await engine.close();
  `, f.path, JSON.stringify(scope)], { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout).docs.length, 1);
  assert.equal(JSON.parse(child.stdout).state.pending, true);
  const engine = await f.open();
  f.adapter.getDocument = fetch;
  assert.equal((await engine.run(f.adapter, scope)).cursor, 'cursor1');
  assert.deepEqual(f.calls.filter(([kind]) => kind === 'body').map((call) => call[1]), ['one', 'two']);
  assert.deepEqual(f.calls.filter(([kind]) => kind === 'list').map((call) => call[1]), [undefined, undefined]);
});

test('새 목록 처리 도중 실패해도 이전 완료 커서는 보존하고 다음 요청은 무조건 전체 목록이다', async (t) => {
  const f = await fixture(t);
  await f.engine.run(f.adapter, scope);
  f.advance();
  f.setManifest(manifest([document('one', 'v2')], { etag: 'etag2', cursor: 'cursor2' }));
  f.adapter.getDocument = async () => { throw new Error('합성 오류'); };
  const failed = await f.engine.run(f.adapter, scope);
  assert.equal(failed.etag, 'etag1');
  assert.equal(failed.cursor, 'cursor1');
  assert.equal(failed.pending, true);
  assert.deepEqual(await f.engine.getDocuments(scope), []);
  const db = new DatabaseSync(f.path);
  try {
    const rows = db.prepare('SELECT payload FROM sync_documents').all();
    assert.equal(rows.length, 1);
    assert.deepEqual(JSON.parse(rows[0].payload), document('one'));
  } finally { db.close(); }
  f.setManifest({ status: 'not-modified', etag: 'etag1' });
  assert.equal((await f.engine.run(f.adapter, scope)).status, 'failed');
  assert.deepEqual(f.calls.at(-1), ['list', undefined]);
});

test('불완전·중복·다른 범위 목록과 네트워크·404는 기존 자료를 삭제하지 않는다', async (t) => {
  const f = await fixture(t);
  await f.engine.run(f.adapter, scope);
  f.advance();
  const invalid = [
    { status: 'partial', etag: 'bad', entries: [] },
    manifest([], { metadata: null }), manifest([], { cursor: '' }),
    manifest([], { metadata: { invalid: undefined } }),
    manifest(Array.from({ length: 10_001 }, (_, i) => document(String(i)))),
    manifest(Array.from({ length: 101 }, (_, i) => ({ ...document(String(i)), source: { ...document(String(i)).source, sourceViewId: String(i) } }))),
    manifest([], { scope: { ...scope, accountId: 'other' } }),
    manifest([document('one'), document('one')]),
    manifest([document('foreign', 'v', { ...scope, viewId: 'other' })]),
  ];
  for (const value of invalid) {
    f.setManifest(value);
    assert.equal((await f.engine.run(f.adapter, scope)).status, 'failed');
    assert.equal((await f.engine.getDocuments(scope)).length, 2);
  }
  for (const error of [new Error('합성 네트워크 오류'), new SyncRequestError(404)]) {
    f.adapter.getManifest = async () => { throw error; };
    assert.equal((await f.engine.run(f.adapter, scope)).status, 'failed');
    assert.equal((await f.engine.getDocuments(scope)).length, 2);
  }
});

test('본문의 문서·조회 위키·판·버전 불일치와 잘못된 본문은 완료시키지 않는다', async (t) => {
  const f = await fixture(t);
  f.setDocs([document('one')]);
  for (const key of ['documentId', 'revisionId', 'sourceViewId', 'version']) {
    f.adapter.getDocument = async () => ({ ...document('one'), source: { ...document('one').source, [key]: 'wrong' } });
    assert.equal((await f.engine.run(f.adapter, scope)).status, 'failed');
    assert.equal((await f.engine.getState(scope)).etag, undefined);
  }
  f.adapter.getDocument = async () => ({ ...document('one'), body: null });
  assert.equal((await f.engine.run(f.adapter, scope)).status, 'failed');
  assert.deepEqual(await f.engine.getDocuments(scope), []);
});

test('정상 빈 목록은 즉시 문서·FTS·C4 근거 기억을 제외한다', async (t) => {
  const f = await fixture(t);
  await f.engine.run(f.adapter, scope);
  const memory = await openSqliteMemoryStore(f.path);
  const conversation = { source: scope, conversationId: 'c', modeId: 'normal', branchId: 'main' };
  await memory.appendMessage({ id: 'm', scope: conversation, role: 'user', text: '합성', evidence: [], createdAt: '2026-10-27T00:00:00Z' });
  await memory.appendEvent({ id: 'e', scope: conversation, kind: 'decision', status: 'confirmed', text: '합성', sourceMessageId: 'm', sources: [document('one').source], createdAt: '2026-10-27T00:00:00Z' });
  f.advance();
  f.setDocs([]);
  assert.equal((await f.engine.run(f.adapter, scope)).total, 0);
  assert.deepEqual(await f.engine.getDocuments(scope), []);
  assert.deepEqual(await memory.getCurrent(conversation), []);
  await memory.close();
  const db = new DatabaseSync(f.path);
  try { assert.equal(db.prepare('SELECT count(*) AS n FROM retrieval_fts').get().n, 0); }
  finally { db.close(); }
});

test('401·403은 해당 연결만 중단하고 명시적 재개 전에는 요청하지 않는다', async (t) => {
  const f = await fixture(t);
  for (const status of [401, 403]) {
    f.adapter.getManifest = async (scoped) => {
      if (scoped.accountId === scope.accountId) throw new SyncRequestError(status);
      return manifest([], { scope: scoped });
    };
    assert.equal((await f.engine.run(f.adapter, scope)).status, 'blocked');
    assert.equal((await f.engine.run(f.adapter, { ...scope, accountId: `other${status}` })).status, 'complete');
    await f.engine.resume(scope);
  }
});

test('인증 철회는 원본을 보존하면서 즉시 조회와 색인에서 제외하고 재검증 후 복구한다', async (t) => {
  const f = await fixture(t);
  await f.engine.run(f.adapter, scope);
  f.advance();
  const list = f.adapter.getManifest;
  f.adapter.getManifest = async () => { throw new SyncRequestError(403); };
  assert.equal((await f.engine.run(f.adapter, scope)).available, false);
  assert.deepEqual(await f.engine.getDocuments(scope), []);
  const db = new DatabaseSync(f.path);
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM sync_documents').get().n, 2);
    assert.equal(db.prepare('SELECT count(*) AS n FROM retrieval_fts').get().n, 0);
    await f.engine.close();
    const engine = await f.open();
    await engine.resume(scope);
    assert.deepEqual(await engine.getDocuments(scope), []);
    f.adapter.getManifest = list;
    assert.equal((await engine.run(f.adapter, scope)).available, true);
    assert.equal((await engine.getDocuments(scope)).length, 2);
    assert.equal(db.prepare('SELECT count(*) AS n FROM retrieval_fts').get().n, 2);
  } finally { db.close(); }
});

test('429는 서버의 재시도 시각 전 호출을 보류하고 이후 재시도한다', async (t) => {
  const f = await fixture(t);
  let calls = 0;
  const retryAt = f.time.now() + 50_000;
  f.adapter.getManifest = async () => { calls++; throw new SyncRequestError(429, retryAt); };
  assert.equal((await f.engine.run(f.adapter, scope)).retryAt, retryAt);
  await f.engine.run(f.adapter, scope);
  assert.equal(calls, 1);
  f.advance(50_000);
  await f.engine.run(f.adapter, scope);
  assert.equal(calls, 2);
});

test('취소와 인증 거부가 경합해도 401·403이 우선하여 자료 노출을 막는다', async (t) => {
  for (const status of [401, 403]) for (const stage of ['manifest', 'body']) for (const cancel of ['pause', 'stop', 'signal']) {
    await t.test(`${status} ${stage} ${cancel}`, async (child) => {
      const f = await fixture(child);
      await f.engine.run(f.adapter, scope);
      f.advance();
      const controller = new AbortController();
      const deny = async () => {
        if (cancel === 'signal') controller.abort();
        else f.engine[cancel](scope);
        throw new SyncRequestError(status);
      };
      if (stage === 'manifest') f.adapter.getManifest = deny;
      else { f.setDocs([document('one', 'v2'), document('two')]); f.adapter.getDocument = deny; }
      const state = await f.engine.run(f.adapter, scope, { signal: controller.signal });
      assert.equal(state.status, 'blocked');
      assert.equal(state.available, false);
      assert.deepEqual(await f.engine.getDocuments(scope), []);
      const db = new DatabaseSync(f.path);
      try { assert.equal(db.prepare('SELECT count(*) AS n FROM retrieval_fts').get().n, 0); }
      finally { db.close(); }
      await f.engine.close();
      const restarted = await f.open();
      await restarted.resume(scope);
      assert.deepEqual(await restarted.getDocuments(scope), []);
    });
  }
});

test('변경 본문의 검증·저장 실패와 취소는 기존 원본을 보존하고 재시도로 교체한다', async (t) => {
  for (const failure of ['404', 'mismatch', 'cancel', 'storage']) await t.test(failure, async (child) => {
    const f = await fixture(child);
    await f.engine.run(f.adapter, scope);
    f.advance();
    f.setDocs([document('one', 'v2'), document('two')]);
    const fetch = f.adapter.getDocument;
    const db = new DatabaseSync(f.path);
    try {
      if (failure === 'storage') db.exec("CREATE TRIGGER reject_document BEFORE INSERT ON sync_documents BEGIN SELECT RAISE(ABORT, '합성 저장 실패'); END");
      f.adapter.getDocument = async (source) => {
        if (failure === '404') throw new SyncRequestError(404);
        if (failure === 'mismatch') return document('one', 'wrong');
        if (failure === 'cancel') f.engine.stop(scope);
        return fetch(source);
      };
      assert.equal((await f.engine.run(f.adapter, scope)).status, failure === 'cancel' ? 'stopped' : 'failed');
      assert.deepEqual(JSON.parse(db.prepare("SELECT payload FROM sync_documents WHERE id = 'one'").get().payload), document('one'));
      assert.deepEqual((await f.engine.getDocuments(scope)).map((doc) => doc.source.documentId), ['two']);
      assert.equal(db.prepare("SELECT count(*) AS n FROM retrieval_documents WHERE json_extract(payload, '$.document.source.documentId') = 'one'").get().n, 0);
      await f.engine.close();
      const engine = await f.open();
      await engine.resume(scope);
      db.exec('DROP TRIGGER IF EXISTS reject_document');
      f.adapter.getDocument = fetch;
      assert.equal((await engine.run(f.adapter, scope)).status, 'complete');
      assert.equal((await engine.getDocuments(scope))[0].source.version, 'v2');
      assert.equal(JSON.parse(db.prepare("SELECT payload FROM sync_documents WHERE id = 'one'").get().payload).source.version, 'v2');
      assert.equal(db.prepare('SELECT count(*) AS n FROM retrieval_fts').get().n, 2);
    } finally { db.close(); }
  });
});

test('보류된 원본과 같은 판이 다시 목록에 나타나도 재검증한 뒤 조회와 색인을 복구한다', async (t) => {
  const f = await fixture(t);
  await f.engine.run(f.adapter, scope);
  f.advance();
  f.setDocs([document('one', 'v2'), document('two')]);
  const fetch = f.adapter.getDocument;
  f.adapter.getDocument = async () => { throw new SyncRequestError(404); };
  assert.equal((await f.engine.run(f.adapter, scope)).status, 'failed');
  f.setDocs([document('one'), document('two')]);
  f.adapter.getDocument = fetch;
  assert.equal((await f.engine.run(f.adapter, scope)).status, 'complete');
  assert.deepEqual(await f.engine.getDocuments(scope), [document('one'), document('two')]);
  assert.equal(f.calls.filter(([kind]) => kind === 'body').length, 3);
});

test('일시 정지·중단·외부 취소는 진행을 보존하고 재개하며 중복 실행을 거부한다', async (t) => {
  const f = await fixture(t);
  const fetch = f.adapter.getDocument;
  f.adapter.getDocument = async (source) => {
    const doc = await fetch(source);
    if (source.documentId === 'two') f.engine.pause(scope);
    return doc;
  };
  const running = f.engine.run(f.adapter, scope);
  await assert.rejects(f.engine.run(f.adapter, scope));
  assert.equal((await running).status, 'paused');
  assert.equal((await f.engine.getDocuments(scope)).length, 1);
  await f.engine.run(f.adapter, scope);
  assert.equal((await f.engine.getState(scope)).status, 'paused');
  await f.engine.resume(scope);
  f.adapter.getDocument = fetch;
  assert.equal((await f.engine.run(f.adapter, scope)).status, 'complete');
  f.advance();
  const controller = new AbortController();
  controller.abort();
  assert.equal((await f.engine.run(f.adapter, scope, { signal: controller.signal })).status, 'stopped');
});

test('서버·계정·루트·조회 위키 범위를 분리하고 같은 문서도 합치지 않는다', async (t) => {
  const f = await fixture(t);
  const scopes = [scope, ...Object.keys(scope).map((key) => ({ ...scope, [key]: 'other' }))];
  for (const scoped of scopes) {
    f.setDocs([document('one', scoped.viewId, scoped)]);
    assert.equal((await f.engine.run(f.adapter, scoped)).status, 'complete');
  }
  for (const scoped of scopes) assert.deepEqual((await f.engine.getDocuments(scoped))[0].source.scope, scoped);
});

test('FTS 삽입 실패는 문서 저장을 함께 롤백하고 재시도하면 함께 저장한다', async (t) => {
  const f = await fixture(t);
  f.setDocs([document('one')]);
  const db = new DatabaseSync(f.path);
  db.exec('DROP TABLE retrieval_fts; CREATE TABLE retrieval_fts (body TEXT CHECK (0))');
  assert.equal((await f.engine.run(f.adapter, scope)).status, 'failed');
  assert.deepEqual(await f.engine.getDocuments(scope), []);
  db.exec("DROP TABLE retrieval_fts; CREATE VIRTUAL TABLE retrieval_fts USING fts5(body, tokenize='trigram')");
  assert.equal((await f.engine.run(f.adapter, scope)).status, 'complete');
  assert.equal(db.prepare("SELECT count(*) AS n FROM retrieval_fts WHERE retrieval_fts MATCH 'syntheticcontent'").get().n, 1);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  db.close();
});

test('worker 의존 변경도 C7 시험을 선택하고 잘못된 경로는 거부한다', async () => {
  const deps = JSON.parse(await readFile('scripts/test-dependencies.json', 'utf8'));
  const file = 'tests/c7/sync.test.mjs';
  for (const changed of ['packages/core/src/sync/worker.ts', 'packages/core/src/storage/migrations.ts', 'packages/core/src/retrieval/database.ts']) {
    assert.deepEqual(selectTests([file], [changed], [], deps), [file]);
  }
  await assert.rejects(openSqliteSyncEngine(''));
});

test('공개 C7 적재가 C5 검색·별칭·연결·문맥에 반영되고 삭제와 403은 해당 범위만 회수한다', async (t) => {
  const f = await fixture(t);
  const linked = { ...document('one'), outgoingLinks: [{ label: '합성 연결', target: document('two').source }] };
  f.setDocs([linked, document('two')]);
  const retrieval = await openSqliteRetrievalService(f.path);
  try {
    assert.equal((await f.engine.run(f.adapter, scope)).status, 'complete');
    assert.equal((await retrieval.search(query('syntheticcontent'))).length, 2);
    assert.equal((await retrieval.findAliases(query('합성별명'))).length, 2);
    assert.deepEqual((await retrieval.followLinks(linked.source, query('합성 one'))).map((row) => row.source.documentId), ['two']);
    assert.equal((await retrieval.search(query('syntheticcontent'))).length, 2);
    f.advance();
    f.setDocs([document('one')]);
    await f.engine.run(f.adapter, scope);
    assert.deepEqual((await retrieval.search(query('syntheticcontent'))).map((row) => row.source.documentId), ['one']);
    const other = { ...scope, accountId: 'other' };
    await retrieval.upsert({ document: document('other', 'v1', other), modeIds: ['normal'], syncedAt: '2026-10-27T00:00:00Z' });
    // C5 공개 경로에 이미 적재된 같은 범위의 자료도 회수해야 한다.
    await retrieval.upsert({ document: document('preexisting'), modeIds: ['normal'], syncedAt: '2026-10-27T00:00:00Z' });
    f.advance();
    f.adapter.getManifest = async () => { f.engine.stop(scope); throw new SyncRequestError(403); };
    assert.equal((await f.engine.run(f.adapter, scope)).status, 'blocked');
    assert.deepEqual(await retrieval.search(query('syntheticcontent')), []);
    assert.deepEqual((await retrieval.search(query('syntheticcontent'))), []);
    assert.equal((await retrieval.search(query('syntheticcontent', other))).length, 1);
    const db = new DatabaseSync(f.path);
    try { assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'sync_fts'").get().n, 0); }
    finally { db.close(); }
  } finally { await retrieval.close(); }
});

test('공개 동기화에서 지정한 모드에만 C5 문서를 노출한다', async (t) => {
  const f = await fixture(t);
  await f.engine.close();
  const engine = await f.open(['synthetic-lore']);
  const retrieval = await openSqliteRetrievalService(f.path);
  try {
    await engine.run(f.adapter, scope);
    assert.deepEqual(await retrieval.search(query('syntheticcontent')), []);
    assert.equal((await retrieval.search(query('syntheticcontent', scope, 'synthetic-lore'))).length, 2);
    await engine.close();
    const next = await f.open(['normal']);
    f.advance();
    f.setManifest({ status: 'not-modified', etag: 'etag1' });
    await next.run(f.adapter, scope);
    assert.deepEqual(await retrieval.search(query('syntheticcontent', scope, 'synthetic-lore')), []);
    assert.equal((await retrieval.search(query('syntheticcontent'))).length, 2);
  } finally { await retrieval.close(); }
});

test('기존 C7 별도 색인은 조회 가능한 원본만 C5에 옮기고 제거한다', async (t) => {
  for (const blocked of [false, true]) await t.test(blocked ? '회수 범위' : '판 변경 제외', async (child) => {
    const f = await fixture(child);
    await f.engine.run(f.adapter, scope);
    f.advance();
    if (blocked) f.adapter.getManifest = async () => { throw new SyncRequestError(403); };
    else {
      f.setDocs([document('one', 'v2'), document('two')]);
      f.adapter.getDocument = async () => { throw new SyncRequestError(404); };
    }
    await f.engine.run(f.adapter, scope);
    await f.engine.close();
    const retrieval = await openSqliteRetrievalService(f.path);
    try {
      // 구버전 C7은 제외를 C5에 전달하지 않았으므로 이전 직전에도 색인이 남아 있다.
      for (const doc of [document('one'), document('two'), document('deleted')]) {
        await retrieval.upsert({ document: doc, modeIds: ['normal'], syncedAt: '2026-10-27T00:00:00Z' });
      }
      assert.deepEqual((await retrieval.search(query('syntheticcontent'))).map((row) => row.source.documentId), ['one', 'two', 'deleted']);
      const db = new DatabaseSync(f.path);
      try { db.exec('CREATE VIRTUAL TABLE sync_fts USING fts5(scope UNINDEXED, id UNINDEXED, title, aliases, body)'); }
      finally { db.close(); }
      const engine = await f.open();
      assert.deepEqual((await retrieval.search(query('syntheticcontent'))).map((row) => row.source.documentId), blocked ? [] : ['two']);
      assert.deepEqual((await retrieval.search(query('syntheticcontent'))).map((row) => row.source.documentId), blocked ? [] : ['two']);
      // 정상 완료에서도 같은 원본 집합을 기준으로 다시 대조해야 한다.
      await retrieval.upsert({ document: document('deleted'), modeIds: ['normal'], syncedAt: '2026-10-27T00:00:00Z' });
      await engine.resume(scope);
      f.advance();
      f.adapter.getManifest = async () => manifest([document('two')]);
      assert.equal((await engine.run(f.adapter, scope)).status, 'complete');
      assert.deepEqual((await retrieval.search(query('syntheticcontent'))).map((row) => row.source.documentId), ['two']);
      await retrieval.upsert({ document: document('deleted'), modeIds: ['normal'], syncedAt: '2026-10-27T00:00:00Z' });
      f.advance();
      f.adapter.getManifest = async () => ({ status: 'not-modified', etag: 'etag1' });
      assert.equal((await engine.run(f.adapter, scope)).status, 'complete');
      assert.deepEqual((await retrieval.search(query('syntheticcontent'))).map((row) => row.source.documentId), ['two']);
      const migrated = new DatabaseSync(f.path);
      try { assert.equal(migrated.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'sync_fts'").get().n, 0); }
      finally { migrated.close(); }
    } finally { await retrieval.close(); }
  });
});
