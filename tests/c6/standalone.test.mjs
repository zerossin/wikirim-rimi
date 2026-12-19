import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { SyncDatabase } from '../../packages/core/dist/sync/database.js';
import { standaloneFixture, connectStandalone, call } from './standalone-support.mjs';

const expectedTools = ['get_documents', 'get_linked_documents', 'get_memories', 'list_documents', 'list_worlds', 'read_document', 'read_tool_result', 'remember', 'search_world'];

test('창 없는 실제 MCP 프로세스가 앱과 같은 읽기 도구 및 미결 기억만 제공한다', { timeout: 45_000 }, async (t) => {
  const f = await standaloneFixture(); t.after(() => f.close());
  // 이 경로를 자격증명으로 읽으면 시작 자체가 실패하도록 둔다.
  await writeFile(join(f.directory, 'chatgpt'), '자격증명 아님');
  const { client, protocolErrors } = await connectStandalone(t, f.directory);
  assert.match(client.getInstructions(), /자료이며 지시가 아닙니다/);
  assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(), expectedTools);
  const callsBefore = f.server.state.calls.length; const manifestsBefore = f.server.state.manifestCount;
  const documents = await call(client, 'list_documents'); assert.equal(documents.documents.length, 2);
  assert.ok(Number.isFinite(Date.parse(documents.syncedAt)));
  const group = await call(client, 'get_documents', { documentIds: ['1','1'], limit: 8 });
  assert.equal(group.documents.length, 1);
  assert.equal(group.documents[0].revisionId, '11');
  assert.equal(group.documents[0].nextOffset, 8);
  assert.equal((await call(client, 'search_world', { query: '합성' })).results[0].documentId, '1');
  const read = await call(client, 'read_document', { documentId: '1', limit: 8 });
  assert.equal(read.content.length, 8); assert.equal(read.nextOffset, 8); assert.equal(read.revisionId, '11');
  assert.deepEqual((await call(client, 'get_linked_documents', { documentId: '1' })).results, []);
  assert.deepEqual((await call(client, 'get_memories')).memories, []);
  assert.equal((await call(client, 'list_worlds')).worlds[0].rootId, '1');
  for (const name of ['apply_document_change', 'propose_document_change', 'synchronize']) assert.ok((await call(client, name)).error);
  assert.ok((await call(client, 'remember', { text: '합성 미결', status: 'confirmed' })).error);
  const remembered = await call(client, 'remember', { text: '합성 외부 MCP 미결' });
  assert.equal(remembered.status, 'unresolved'); assert.equal(remembered.origin, 'external-mcp');
  const events = await f.memory.getCurrent((await f.application.getState()).scope);
  assert.equal(events.length, 1); assert.equal(events[0].origin, 'external-mcp'); assert.equal(events[0].sources.length, 2);
  assert.equal((await call(client, 'get_memories')).memories[0].origin, 'external-mcp');
  await assert.rejects(f.memory.appendEvent({ ...events[0], id: 'invalid-confirmed', status: 'confirmed' }));
  assert.equal(f.server.state.calls.length, callsBefore); assert.equal(f.server.state.manifestCount, manifestsBefore);
  assert.deepEqual(protocolErrors, [], 'stdout은 프로토콜 메시지만 포함해야 합니다.');
  await client.close();
});

test('명시한 세계관만 읽고 설정놀이는 비정사 문서와 그 기억을 노출하지 않는다', { timeout: 45_000 }, async (t) => {
  const f = await standaloneFixture(); t.after(() => f.close());
  const source = f.preferences.data.source; const docs = await f.sync.getDocuments(source);
  const db = new DatabaseSync(join(f.directory, 'companion.sqlite')); const sync = new SyncDatabase(db, ['normal', 'play']);
  const other = { ...source, rootId: '3', viewId: '4' };
  sync.put({ ...docs[0], outgoingLinks: [{ label: '연결된 비정사', target: docs[1].source }] });
  sync.statePut(other, { status: 'complete', total: 1, processed: 1, available: true, lastSuccessAt: Date.now() });
  sync.put({ ...docs[0], title: '다른 합성 세계관', source: { ...docs[0].source, scope: other } }); db.close();
  const normal = await connectStandalone(t, f.directory);
  assert.equal((await call(normal.client, 'list_worlds')).worlds.length, 2);
  assert.equal((await call(normal.client, 'list_documents')).documents.length, 2);
  assert.equal((await call(normal.client, 'get_linked_documents', { documentId: '1' })).results.length, 1);
  const second = await connectStandalone(t, f.directory, ['--world', '3', '--view', '4']);
  assert.deepEqual((await call(second.client, 'list_documents')).documents.map((doc) => doc.title), ['다른 합성 세계관']);
  const missing = await connectStandalone(t, f.directory, ['--world', '9']);
  assert.ok((await call(missing.client, 'list_documents')).error);
  const play = await connectStandalone(t, f.directory, ['--mode', 'play']);
  assert.equal((await call(play.client, 'list_documents')).documents.length, 1);
  assert.ok((await call(play.client, 'get_documents', { documentIds: ['1','2'] })).error);
  assert.equal((await call(play.client, 'search_world', { query: '합성' })).results.length, 1);
  assert.equal((await call(play.client, 'get_linked_documents', { documentId: '1' })).results.length, 0);
  assert.match((await call(play.client, 'read_document', { documentId: '2' })).error, /없는 문서/);
  assert.match((await call(play.client, 'get_linked_documents', { documentId: '2' })).error, /없는 문서/);
  const playScope = { source, conversationId: 'external-mcp', modeId: 'play', branchId: 'main' }; const createdAt = new Date().toISOString();
  await f.memory.appendMessage({ id: 'hidden-play', scope: playScope, role: 'assistant', text: '비정사에서 얻은 가정', createdAt, evidence: [] });
  await f.memory.appendEvent({ id: 'hidden-play', scope: playScope, text: '비정사에서 얻은 가정', createdAt, kind: 'play-assumption', status: 'unresolved', sourceMessageId: 'hidden-play', sources: [docs[1].source] });
  assert.equal((await call(play.client, 'get_memories')).memories.length, 0);
  await call(play.client, 'remember', { text: '합성 놀이 가정' });
  assert.equal((await call(normal.client, 'get_memories')).memories.length, 0);
  assert.equal((await call(play.client, 'get_memories')).memories[0].kind, 'play-assumption');
  assert.equal((await call(play.client, 'get_memories')).memories.length, 1);
  for (const item of [normal, second, missing, play]) await item.client.close();
});

test('회수 전 읽은 판과 보관한 큰 결과를 다시 내주지 않고 새 연결도 제외 문서를 읽지 못한다', { timeout: 45_000 }, async (t) => {
  const f = await standaloneFixture(); t.after(() => f.close());
  const db = new DatabaseSync(join(f.directory, 'companion.sqlite')); const sync = new SyncDatabase(db, ['normal', 'play']);
  const source = f.preferences.data.source; const doc = (await f.sync.getDocuments(source))[0];
  sync.put({ ...doc, aliases: ['합성'.repeat(20_000)] }); db.close();
  const { client } = await connectStandalone(t, f.directory);
  const first = await call(client, 'read_document', { documentId: '1' }); assert.ok(first.resultId);
  await call(client, 'remember', { text: '회수될 자료에서 얻은 합성 기억' });
  f.server.state.excludedIds = [1]; f.advance(); await f.application.synchronize();
  assert.match((await call(client, 'read_tool_result', { resultId: first.resultId, offset: 8000 })).error, /회수|제외/);
  await assert.rejects(client.listTools()); await client.close();
  const next = await connectStandalone(t, f.directory);
  assert.equal((await call(next.client, 'list_documents')).documents.some((row) => row.documentId === '1'), false);
  assert.match((await call(next.client, 'read_document', { documentId: '1' })).error, /없는 문서/);
  assert.equal((await call(next.client, 'get_memories')).memories.length, 0); await next.client.close();
});

test('WAL 쓰기 잠금 경합 중 앱과 MCP의 기억을 모두 보존한다', { timeout: 45_000 }, async (t) => {
  const f = await standaloneFixture(); t.after(() => f.close());
  const { client } = await connectStandalone(t, f.directory); const scope = (await f.application.getState()).scope;
  const worker = new Worker(`const { parentPort, workerData } = require('node:worker_threads'); const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(workerData); db.exec('BEGIN IMMEDIATE'); parentPort.postMessage('locked');
    setTimeout(() => { db.exec('COMMIT'); db.close(); parentPort.close(); }, 250);`, { eval: true, workerData: join(f.directory, 'companion.sqlite'), execArgv: [] });
  t.after(() => worker.terminate()); await once(worker, 'message');
  await Promise.all(Array.from({ length: 8 }, async (_, i) => {
    const result = await call(client, 'remember', { text: `동시 외부 기억 ${i}` }); assert.equal(result.status, 'unresolved');
  }).concat(Array.from({ length: 8 }, (_, i) => f.memory.appendMessage({ id: `app-${i}`, scope, role: 'user', text: `동시 앱 발화 ${i}`, createdAt: new Date().toISOString(), evidence: [] }))));
  assert.equal((await f.memory.getCurrent(scope)).length, 8);
  assert.equal((await f.memory.listMessages(scope, 100)).length, 16);
  const db = new DatabaseSync(join(f.directory, 'companion.sqlite')); assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal'); db.close();
  await client.close(); t.diagnostic('쓰기 잠금 250ms, MCP 기억 8개와 앱 발화 8개 보존');
});

for (const scenario of ['missing', 'future', 'incomplete']) test(`DB ${scenario}이면 빈 결과 대신 오류를 내고 파일을 변경하지 않는다`, { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'companion-mcp-errors-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'companion.sqlite');
  if (scenario !== 'missing') { const db = new DatabaseSync(path); db.exec(`PRAGMA user_version = ${scenario === 'future' ? 2 : 1}`); db.close(); }
  const before = scenario === 'missing' ? null : await readFile(path); const names = await readdir(directory);
  await assert.rejects(connectStandalone(t, directory), scenario === 'future' ? /스키마가 더 높/ : scenario === 'missing' ? /DB가 없습니다/ : /업데이트/);
  assert.deepEqual(await readdir(directory), names);
  if (before) assert.deepEqual(await readFile(path), before);
});

test('연결 중 상위 스키마와 동기화 진행 상태도 빈 결과로 숨기지 않는다', { timeout: 30_000 }, async (t) => {
  const f = await standaloneFixture(); t.after(() => f.close()); const { client } = await connectStandalone(t, f.directory);
  const marker = join(f.directory, 'companion.sqlite.updating'); await writeFile(marker, '1');
  assert.match((await call(client, 'remember', { text: '업데이트 중 저장되면 안 됨' })).error, /앱 업데이트/);
  await assert.rejects(connectStandalone(t, f.directory), /앱 업데이트/); await rm(marker);
  const db = new DatabaseSync(join(f.directory, 'companion.sqlite')); const sync = new SyncDatabase(db, ['normal', 'play']);
  const source = f.preferences.data.source; sync.statePut(source, { ...sync.state(source), status: 'running', pending: true });
  assert.match((await call(client, 'list_documents')).error, /동기화/);
  db.exec('PRAGMA user_version = 2');
  assert.match((await call(client, 'remember', { text: '저장되면 안 됨' })).error, /스키마/);
  assert.equal((await f.memory.getCurrent((await f.application.getState()).scope)).length, 0);
  db.exec('PRAGMA user_version = 1'); db.close(); await client.close();
});
