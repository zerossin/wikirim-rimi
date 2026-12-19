import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openSqliteRetrievalService, openSqliteMemoryStore } from '@companion/core';

const sourceScope = { serverId: 'synthetic', accountId: 'a', rootId: 'world', viewId: 'canon' };
const scope = { source: sourceScope, conversationId: 'chat', modeId: 'normal', branchId: 'main' };
const source = (id, extra = {}) => ({ scope: sourceScope, documentId: id, revisionId: 'r1', sourceViewId: 'canon', version: 'v1', ...extra });
const value = (id, extra = {}, metadata = {}) => ({
  document: { source: source(id), title: id, aliases: [], body: '합성 본문', syntaxVersion: 'synthetic-v1', outgoingLinks: [], isEffectiveCanon: true, ...extra },
  modeIds: ['normal'], syncedAt: '2026-10-27T00:00:00Z', ...metadata,
});
const query = (text, extra = {}, paging = {}) => ({ scope, text, canonOnly: true, ...paging, ...extra });
const ids = (rows) => rows.map((row) => row.source.documentId);
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'companion-c5-'));
  const path = join(directory, 'data.sqlite');
  const stores = [];
  t.after(async () => {
    await Promise.allSettled(stores.map((store) => store.close()));
    await rm(directory, { recursive: true, force: true });
  });
  const open = async () => { const store = await openSqliteRetrievalService(path); stores.push(store); return store; };
  return { path, open, store: await open() };
}

test('정확한 제목·별칭, 부분 일치, FTS5 순서와 한두 글자·동명이인을 보존한다', async (t) => {
  const { store } = await fixture(t);
  await store.upsert(value('fts', { body: '은빛기사의 합성 이야기' }));
  await store.upsert(value('partial', { title: '은빛기사단' }));
  await store.upsert(value('exact', { title: '은빛기사', aliases: ['린', '하린'] }));
  await store.upsert(value('namesake', { title: '은빛기사', aliases: ['린'] }));
  assert.deepEqual(ids(await store.search(query('은빛기사'))), ['exact', 'namesake', 'partial', 'fts']);
  assert.deepEqual(ids(await store.findAliases(query('린'))), ['exact', 'namesake']);
  assert.deepEqual(ids(await store.search(query('하린'))), ['exact']);
  assert.deepEqual(ids(await store.search(query('이야기'))), ['fts']);
  assert.deepEqual(await store.search(query('없는합성어')), []);
  assert.deepEqual(await store.search(query('  ')), []);
  assert.deepEqual(await store.search(query('은빛기사', {}, { limit: 0 })), []);
  assert.deepEqual(ids(await store.search(query('은빛기사', {}, { offset: 1, limit: 2 }))), ['namesake', 'partial']);
  assert.deepEqual(await store.search(query('" OR * : (')), []);
});

test('서버·계정·루트·조회 위키·모드와 정사 조건을 검색 전에 분리한다', async (t) => {
  const { store } = await fixture(t);
  await store.upsert(value('base', { title: '동명' }));
  for (const key of Object.keys(sourceScope)) {
    await store.upsert(value('base', { title: '동명', source: source('base', { scope: { ...sourceScope, [key]: 'other' } }) }));
  }
  await store.upsert(value('play', { title: '동명' }, { modeIds: ['play'] }));
  await store.upsert(value('noncanon', { title: '동명', isEffectiveCanon: false }));
  assert.deepEqual(ids(await store.search(query('동명'))), ['base']);
  for (const key of Object.keys(sourceScope)) {
    const rows = await store.search(query('동명', { scope: { ...scope, source: { ...sourceScope, [key]: 'other' } } }));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].source.scope[key], 'other');
  }
  assert.deepEqual(ids(await store.search(query('동명', { canonOnly: false }))), ['base', 'noncanon']);
  assert.deepEqual(ids(await store.search(query('동명', { scope: { ...scope, modeId: 'play' } }))), ['play']);
});

test('정규화로 길이가 달라져도 검색과 문맥 근거에 원문 검색 구절을 보존한다', async (t) => {
  const { store } = await fixture(t);
  const prefixes = ['가'.normalize('NFD').repeat(1000), ' '.repeat(1000), 'ﬃ'.repeat(1000),
    'a\u0308'.repeat(1000), 'İ'.repeat(1000)];
  const cases = prefixes.map((prefix, index) => ({ prefix, needle: `표적문구${index}`, original: `표적문구${index}`.normalize('NFD') }));
  cases.push({ prefix: 'x'.repeat(1000), needle: 'fi목표', original: 'ﬃ목표' },
    { prefix: '앞'.repeat(1000), needle: '긴'.repeat(900), original: '긴'.repeat(900) });
  for (const [index, { prefix, needle, original }] of cases.entries()) {
    const body = prefix + original + ' 뒤쪽 합성 본문';
    await store.upsert(value(`normalized${index}`, { body }));
    const results = await store.search(query(needle));
    assert.deepEqual(ids(results), [`normalized${index}`]);
    assert.ok(results[0].excerpt.includes(original), `검색 근거 누락: ${index}`);
    assert.ok(body.includes(results[0].excerpt), `원문 변형: ${index}`);

  }
});

test('같은 문서의 판과 출처 위키를 합치지 않고 정확한 버전만 삭제한다', async (t) => {
  const { store } = await fixture(t);
  const sources = [source('same'), source('same', { revisionId: 'r2' }), source('same', { sourceViewId: 'inherited' })];
  for (const ref of sources) await store.upsert(value('same', { source: ref, title: '동명이인' }));
  assert.equal((await store.findAliases(query('동명이인'))).length, 3);
  await store.remove(sources[1]);
  assert.deepEqual((await store.findAliases(query('동명이인'))).map((e) => e.source), [sources[0], sources[2]]);
});

test('연결은 정확한 출처의 한 단계씩 쪽으로 읽고 순환·다른 범위를 배제한다', async (t) => {
  const { store } = await fixture(t);
  const links = (sources) => sources.map((target) => ({ label: '서버 투영', target }));
  await store.upsert(value('a', { title: '시작점', outgoingLinks: links([source('b'), null, source('stale', { version: 'old' }), source('foreign', { scope: { ...sourceScope, accountId: 'other' } })]) }));
  await store.upsert(value('b', { outgoingLinks: links([source('a'), source('c')]) }));
  await store.upsert(value('c'));
  await store.upsert(value('stale'));
  await store.upsert(value('foreign', { source: source('foreign', { scope: { ...sourceScope, accountId: 'other' } }) }));
  assert.deepEqual(ids(await store.followLinks(source('a'), query('a'))), ['b']);
  assert.deepEqual(ids(await store.followLinks(source('b'), query('a'))), ['a', 'c']);
  assert.deepEqual(ids(await store.search(query('시작점'))), ['a']);
  assert.deepEqual(await store.followLinks(source('a', { version: 'old' }), query('a')), []);
  for (let i = 0; i < 35; i++) await store.upsert(value(`n${i}`));
  await store.upsert(value('hub', { outgoingLinks: links(Array.from({ length: 35 }, (_, i) => source(`n${i}`))) }));
  assert.equal((await store.followLinks(source('hub'), query('hub'))).length, 35);
  assert.equal((await store.followLinks(source('hub'), query('hub', {}, { offset: 30, limit: 10 }))).length, 5);
});

test('본문·별칭·판 갱신과 삭제는 색인 및 다음 문맥에 즉시 반영하고 재시작해도 유지한다', async (t) => {
  const { store, path, open } = await fixture(t);
  await store.upsert(value('a', { aliases: ['옛별칭'], body: '옛본문합성' }));
  await store.upsert(value('a', { source: source('a', { version: 'v2' }), aliases: ['새별칭'], body: '새본문합성' }));
  await store.remove(source('a'));
  assert.deepEqual(await store.search(query('옛별칭')), []);
  assert.deepEqual(await store.search(query('옛본문합성')), []);
  assert.deepEqual(ids(await store.search(query('새본문합성'))), ['a']);
  await store.close();
  const restarted = await open();
  const found = await restarted.search(query('새별칭'));
  assert.equal(found[0].source.version, 'v2');
  await restarted.removeScope(sourceScope);
  assert.deepEqual(await restarted.search(query('새별칭')), []);
  await restarted.close();
  const db = new DatabaseSync(path);
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM retrieval_fts').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM retrieval_names').get().n, 0);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { db.close(); }
});

test('C4 DB 공존, 갱신 롤백, 중단과 잘못된 쪽 범위을 검증한다', async (t) => {
  const { store, path } = await fixture(t);
  const memory = await openSqliteMemoryStore(path);
  try {
    await memory.appendMessage({ id: 'm', scope, role: 'user', text: '합성', createdAt: '2026-10-27T00:00:00Z', evidence: [] });
    await store.upsert(value('a'));
    await assert.rejects(store.upsert(value('a', { aliases: [null] })));
    assert.deepEqual(ids(await store.search(query('a'))), ['a']);
    assert.equal((await memory.listMessages(scope, 5)).length, 1);
    await assert.rejects(store.search(query('a'), { signal: AbortSignal.abort() }));
    for (const offset of [-1, NaN, 1.5, Infinity]) await assert.rejects(store.search(query('a', {}, { offset })));
    await Promise.all([store.close(), store.close()]);
    await assert.rejects(store.search(query('a')));
  } finally { await memory.close(); }
});

test('검색 결과에 총량 예산 없이 offset·limit만 적용한다', async (t) => {
  const { store } = await fixture(t);
  for (let i = 0; i < 40; i++) await store.upsert(value(String(i), { title: '공통 제목' }));
  assert.equal((await store.search(query('공통'))).length, 40);
  const pages = [];
  for (let offset = 0; offset < 40; offset += 7) pages.push(...await store.search(query('공통', { offset, limit: 7 })));
  assert.deepEqual(pages, await store.search(query('공통')));
});

// 개발용 회귀시험이다. 독립 hold-out과 실제 답변의 출처 평가는 DESIGN §8의 T0 수용 관문에서 수행한다.
test('개발용 합성 질문 50개의 Recall@5와 첫 근거 출처 일치율을 측정한다', async (t) => {
  const { store } = await fixture(t);
  for (let i = 0; i < 50; i++) await store.upsert(value(`doc${i}`, { title: `합성인물${i}`, aliases: [`별명${i}`], body: `합성 고유사건${i}기록` }));
  let recalled = 0;
  let matched = 0;
  for (let i = 0; i < 50; i++) {
    const result = await store.search(query(i % 2 ? `별명${i}` : `고유사건${i}기록`, {}, { limit: 5 }));
    if (ids(result).includes(`doc${i}`)) recalled++;
    if (result[0] && JSON.stringify(result[0].source) === JSON.stringify(source(`doc${i}`))) matched++;
  }
  t.diagnostic(`개발용 합성 Recall@5 ${recalled}/50, 첫 근거 출처 일치 ${matched}/50 (독립 평가 아님)`);
  assert.ok(recalled >= 45);
  assert.ok(matched >= 48);
});
