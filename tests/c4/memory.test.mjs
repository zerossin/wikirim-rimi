import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openSqliteMemoryStore } from '@companion/core';
import { selectTests } from '../../scripts/run-tests.mjs';

const sourceScope = { serverId: 'synthetic-server', accountId: 'account-a', rootId: 'world-a', viewId: 'canon' };
const scope = { source: sourceScope, conversationId: 'chat-a', modeId: 'normal', branchId: 'main' };
const source = { scope: sourceScope, documentId: 'doc-a', revisionId: 'rev-a', sourceViewId: 'canon', version: 'v1' };
const message = (id, overrides = {}) => ({
  id, scope, role: 'user', text: '합성 발화', createdAt: '2026-10-27T00:00:00Z', evidence: [], ...overrides,
});
const event = (id, overrides = {}) => ({
  id, scope, kind: 'decision', status: 'confirmed', text: '합성 결정', sourceMessageId: 'm1',
  sources: [], createdAt: '2026-10-27T00:00:01Z', ...overrides,
});
const ids = (items) => items.map((item) => item.id);

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'companion-c4-'));
  const path = join(directory, 'memory.sqlite');
  const stores = [];
  t.after(async () => {
    await Promise.allSettled(stores.map((store) => store.close()));
    await rm(directory, { recursive: true, force: true });
  });
  const open = async () => {
    const store = await openSqliteMemoryStore(path);
    stores.push(store);
    return store;
  };
  return { path, open, store: await open() };
}

test('메시지와 기억이 실제 프로세스 재시작 후 복원되고 스키마 생성은 반복 가능하다', async (t) => {
  const { path, store } = await fixture(t);
  const original = message('m1', { text: "합성 문장 '; DROP TABLE messages; --" });
  await store.appendMessage(original);
  await store.appendEvent(event('e1', { sources: [source] }));
  await store.close();
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { openSqliteMemoryStore } from '@companion/core';
    const store = await openSqliteMemoryStore(process.argv[1]);
    const scope = JSON.parse(process.argv[2]);
    console.log(JSON.stringify({ messages: await store.listMessages(scope, 10), events: await store.getCurrent(scope) }));
    await store.close();
  `, path, JSON.stringify(scope)], { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 0, child.stderr);
  const restored = JSON.parse(child.stdout);
  assert.deepEqual(restored.messages, [original]);
  assert.deepEqual(restored.events, [event('e1', { sources: [source] })]);
  const database = new DatabaseSync(path);
  try {
    assert.equal(database.prepare('PRAGMA user_version').get().user_version, 1);
    assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { database.close(); }
});

test('같은 파일의 다른 연결이 쓰기 잠금을 쥔 동안 실패하지 않고 풀릴 때까지 기다린다', async (t) => {
  const { path, store } = await fixture(t);
  const other = new DatabaseSync(path);
  try {
    other.exec('BEGIN IMMEDIATE');
    const released = new Promise((done) => setTimeout(() => { other.exec('COMMIT'); done(); }, 300));
    await store.appendMessage(message('m1'));
    await released;
  } finally { other.close(); }
  assert.deepEqual(ids(await store.listMessages(scope, 10)), ['m1']);
});

test('최근 메시지는 입력 순서로 반환하고 중복 저장과 잘못된 제한은 거부한다', async (t) => {
  const { store } = await fixture(t);
  await store.appendMessage(message('m1', { createdAt: '2026-10-28T00:00:00Z' }));
  await store.appendMessage(message('m2'));
  await store.appendMessage(message('m3'));
  assert.deepEqual(ids(await store.listMessages(scope, 2)), ['m2', 'm3']);
  assert.deepEqual(await store.listMessages(scope, 0), []);
  await assert.rejects(store.appendMessage(message('m1')));
  for (const limit of [-1, 1.5, NaN, Infinity]) await assert.rejects(store.listMessages(scope, limit));
  assert.equal((await store.listMessages(scope, 99)).length, 3);
});

test('서버·계정·세계관·조회 판·대화·모드·가지의 모든 범위를 분리한다', async (t) => {
  const { store } = await fixture(t);
  const scopes = [scope,
    ...Object.keys(sourceScope).map((key) => ({ ...scope, source: { ...sourceScope, [key]: 'other' } })),
    ...['conversationId', 'modeId', 'branchId'].map((key) => ({ ...scope, [key]: 'other' })),
  ];
  for (const [index, scoped] of scopes.entries()) {
    await store.appendMessage(message('m1', { scope: scoped, text: String(index) }));
    await store.appendEvent(event('e1', { scope: scoped, text: String(index) }));
  }
  for (const [index, scoped] of scopes.entries()) {
    assert.equal((await store.listMessages(scoped, 100)).length, 1);
    assert.equal((await store.listMessages(scoped, 100))[0].text, String(index));
    assert.equal((await store.getCurrent(scoped))[0].text, String(index));
    assert.equal((await store.listEvents(scoped)).length, 1);
  }
});

test('정정과 철회는 원문을 보존하고 마지막 사건만 현재 상태에 남긴다', async (t) => {
  const { store } = await fixture(t);
  await store.appendMessage(message('m1'));
  await store.appendEvent(event('e1'));
  await store.appendEvent(event('e2', { replacesId: 'e1', text: '합성 정정' }));
  assert.deepEqual(ids(await store.getCurrent(scope)), ['e2']);
  await assert.rejects(store.appendEvent(event('fork', { replacesId: 'e1' })));
  await assert.rejects(store.appendEvent(event('e2')));
  await store.appendEvent(event('e3', { replacesId: 'e2', status: 'retracted' }));
  assert.deepEqual(await store.getCurrent(scope), []);
  assert.deepEqual(ids(await store.listEvents(scope)), ['e1', 'e2', 'e3']);
  await store.appendEvent(event('e4', { replacesId: 'e3' }));
  assert.deepEqual(ids(await store.getCurrent(scope)), ['e4']);
});

test('AI 제안과 놀이 가정은 확인된 기억으로 승격하지 않는다', async (t) => {
  const { store } = await fixture(t);
  await store.appendMessage(message('m1'));
  await store.appendMessage(message('ai', { role: 'assistant' }));
  await assert.rejects(store.appendEvent(event('ai-confirmed', { sourceMessageId: 'ai' })));
  await assert.rejects(store.appendEvent(event('play-confirmed', { kind: 'play-assumption' })));
  await store.appendEvent(event('ai-open', { sourceMessageId: 'ai', status: 'unresolved' }));
  await store.appendEvent(event('play-open', { kind: 'play-assumption', status: 'unresolved' }));
  await store.appendEvent(event('preference', { kind: 'preference' }));
  assert.deepEqual(ids(await store.getCurrent(scope)), ['ai-open', 'play-open', 'preference']);
});

test('없는 원본과 다른 범위의 메시지·대체 사건·자료 참조는 거부한다', async (t) => {
  const { store } = await fixture(t);
  await assert.rejects(store.appendEvent(event('missing')));
  await store.appendMessage(message('m1'));
  await store.appendEvent(event('e1'));
  const other = { ...scope, branchId: 'other' };
  await assert.rejects(store.appendEvent(event('wrong-scope', { scope: other })));
  await store.appendMessage(message('m1', { scope: other }));
  await assert.rejects(store.appendEvent(event('wrong-replacement', { scope: other, replacesId: 'e1' })));
  await assert.rejects(store.appendEvent(event('missing-replacement', { replacesId: 'missing' })));
  const foreign = { ...source, scope: { ...sourceScope, accountId: 'other' } };
  await assert.rejects(store.appendEvent(event('foreign', { sources: [foreign] })));
  await assert.rejects(store.appendMessage(message('foreign', { evidence: [{ source: foreign }] })));
  assert.deepEqual(ids(await store.listEvents(scope)), ['e1']);
});

test('출처 무효화는 계보에 전파되고 재시작 뒤에도 과거 기억을 되살리지 않는다', async (t) => {
  const { store, open } = await fixture(t);
  await store.appendMessage(message('m1'));
  await store.appendEvent(event('e1', { sources: [source] }));
  await store.appendEvent(event('e2', { replacesId: 'e1' }));
  const nextVersion = { ...source, version: 'v2' };
  await store.appendEvent(event('fresh', { sources: [nextVersion] }));
  await store.invalidateSource(source);
  await store.invalidateSource(source);
  assert.deepEqual(ids(await store.getCurrent(scope)), ['fresh']);
  await store.close();
  const restarted = await open();
  assert.deepEqual(ids(await restarted.getCurrent(scope)), ['fresh']);
  assert.deepEqual(ids(await restarted.listEvents(scope)), ['e1', 'e2', 'fresh']);
  await restarted.appendEvent(event('late', { sources: [source] }));
  assert.deepEqual(ids(await restarted.getCurrent(scope)), ['fresh']);
});

test('원본 메시지의 근거도 무효화하고 다른 계정과 문서·판·버전은 보존한다', async (t) => {
  const { store } = await fixture(t);
  await store.appendMessage(message('m1', { evidence: [{ source, title: '합성', excerpt: '합성', syncedAt: '2026-10-27T00:00:00Z' }] }));
  await store.appendMessage(message('clean'));
  await store.appendEvent(event('from-message'));
  const variants = ['documentId', 'revisionId', 'sourceViewId', 'version'];
  for (const key of variants) await store.appendEvent(event(key, { sourceMessageId: 'clean', sources: [{ ...source, [key]: 'other' }] }));
  const other = { ...scope, source: { ...sourceScope, accountId: 'other' } };
  await store.appendMessage(message('m1', { scope: other }));
  await store.appendEvent(event('other', { scope: other, sources: [{ ...source, scope: other.source }] }));
  await store.invalidateSource(source);
  assert.deepEqual(ids(await store.getCurrent(scope)), variants);
  assert.deepEqual(ids(await store.getCurrent(other)), ['other']);
  assert.equal((await store.listMessages(scope, 10)).length, 2);
});

test('미래 버전 DB는 열기를 거부하고 파일을 변경하지 않는다', async (t) => {
  const { path, store } = await fixture(t);
  await store.close();
  const database = new DatabaseSync(path);
  database.exec('PRAGMA user_version = 99; CREATE TABLE future_data (value TEXT); INSERT INTO future_data VALUES (\'합성\')');
  database.close();
  const before = await readFile(path);
  await assert.rejects(openSqliteMemoryStore(path));
  assert.deepEqual(await readFile(path), before);
});

test('실패한 마이그레이션은 전체 롤백하고 기존 DB를 초기화하지 않는다', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'companion-c4-migration-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'existing.sqlite');
  const database = new DatabaseSync(path);
  database.exec('CREATE TABLE memory_events (original TEXT); INSERT INTO memory_events VALUES (\'합성\')');
  database.close();
  await assert.rejects(openSqliteMemoryStore(path));
  const restored = new DatabaseSync(path);
  try {
    assert.equal(restored.prepare('PRAGMA user_version').get().user_version, 0);
    assert.equal(restored.prepare('SELECT original FROM memory_events').get().original, '합성');
    assert.equal(restored.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'messages'").get().n, 0);
  } finally { restored.close(); }
});

test('닫기는 중복 호출 가능하고 닫은 뒤 요청은 거부한다', async (t) => {
  const { store } = await fixture(t);
  const writes = Array.from({ length: 20 }, (_, index) => store.appendMessage(message(`m${index}`)));
  await Promise.all(writes);
  assert.equal((await store.listMessages(scope, 100)).length, 20);
  await Promise.all([store.close(), store.close()]);
  await assert.rejects(store.listMessages(scope, 1));
});

test('잘못된 파일 경로는 임시 DB로 대체하지 않고 거부한다', async () => {
  await assert.rejects(openSqliteMemoryStore(''));
  await assert.rejects(openSqliteMemoryStore(null));
});

test('동적으로 실행되는 worker와 마이그레이션 변경도 C4 시험을 선택한다', async () => {
  const dependencies = JSON.parse(await readFile('scripts/test-dependencies.json', 'utf8'));
  const file = 'tests/c4/memory.test.mjs';
  for (const changed of ['packages/core/src/storage/worker.ts', 'packages/core/src/storage/migrations.ts',
    'packages/core/src/memory/ledger.ts', 'packages/core/src/contracts/memory.ts']) {
    assert.deepEqual(selectTests([file], [changed], [], dependencies), [file]);
  }
  assert.deepEqual(selectTests([file], ['packages/core/src/react/index.ts'], [], dependencies), []);
});
