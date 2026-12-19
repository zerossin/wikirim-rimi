import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import electronPath from 'electron';
import { _electron as electron, chromium, expect } from '@playwright/test';

test('로컬 위키림 실서버: 로그인·동기화·기억 회상·문법 등록·설정놀이 쓰기 격리', {
  skip: process.env.COMPANION_LOCAL_WIKIRIM !== '1' && '로컬 스택 전용: COMPANION_LOCAL_WIKIRIM=1로 별도 실행한다.',
  timeout: 180_000,
}, async (t) => {
  const { evidence } = await import('./support.mjs');
  const origin = new URL(process.env.COMPANION_LOCAL_WIKIRIM_URL ?? 'http://localhost:3000');
  assert.equal(origin.protocol, 'http:');
  assert.ok(['localhost', '127.0.0.1'].includes(origin.hostname));
  assert.equal(origin.href, `${origin.origin}/`, '시험 서버에는 경로·자격증명을 넣지 않는다.');
  const report = { localServer: origin.origin, realChatGpt: false, phases: [], completed: false };
  let phase = '빌드'; let application; let browser; let directory; let archiveWiki = async () => {};
  const output = resolve(`out/local-wikirim-${process.pid}`);
  t.after(async () => {
    try {
      try {
        if (application && !report.flowCompleted) {
          report.failure = await application.evaluate(async () => {
            const f = globalThis.localWikirim; const state = await f.application.getState();
            return { notice: state.notice, wikiStatus: state.wikiStatus, requests: f.requests, failures: f.failures };
          });
          t.diagnostic(JSON.stringify(report.failure));
        }
        await application?.evaluate(async () => globalThis.localWikirim.close());
      } finally {
        await application?.close(); await browser?.close();
        await archiveWiki();
        if (directory) {
          assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
          assert.match(directory, /companion-w2-/);
          await rm(directory, { recursive: true, force: true, maxRetries: 3 });
        }
        assert.equal(dirname(output), resolve('out'));
        await rm(output, { recursive: true, force: true, maxRetries: 3 });
      }
      report.completed = report.flowCompleted === true;
    } finally {
      await evidence('local-wikirim', { ...report, phase });
    }
  });
  function passed(name, details = {}) {
    report.phases.push({ name, ...details }); t.diagnostic(`${name}: 통과 ${JSON.stringify(details)}`);
  }
  const built = spawnSync(process.execPath, ['apps/wikirim/build.mjs'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(built.status, 0, built.stderr);
  await mkdir(output, { recursive: true });
  const entry = new URL('../w2/local-wikirim-entry.mjs', import.meta.url);
  await build({ entryPoints: [fileURLToPath(entry)], outfile: join(output, 'main.mjs'), bundle: true, format: 'esm',
    platform: 'node', packages: 'external', define: { 'import.meta.url': JSON.stringify(entry.href) },
    plugins: [{ name: '현재-작업-가지-코어', setup(builder) {
      builder.onResolve({ filter: /^@companion\/core(?:\/electron)?$/ }, ({ path }) => ({
        path: new URL(path.endsWith('/electron') ? '../../packages/core/dist/electron/index.js' : '../../packages/core/dist/index.js', import.meta.url).href,
        external: true,
      }));
    } }] });
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  application = await electron.launch({ executablePath: electronPath, args: [join(output, 'main.mjs'), '--force-device-scale-factor=1'], env });
  const page = await application.firstWindow();
  directory = await application.evaluate(() => globalThis.localWikirim.directory);
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  await expect(page.getByRole('heading', { name: '세계관과 대화를 이어 보세요' })).toBeVisible();
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const externalRequests = [];
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)) await route.continue();
    else { externalRequests.push(url.origin); await route.abort(); }
  });
  const web = await context.newPage();
  phase = '위키림 로그인';
  await page.getByLabel('서버 주소', { exact: true }).fill(origin.origin);
  await page.getByRole('button', { name: '위키림 연결', exact: true }).click();
  await expect.poll(() => application.evaluate(() => globalThis.localWikirim.opened.length)).toBe(1);
  const authorization = await application.evaluate(() => globalThis.localWikirim.opened[0]);
  assert.equal(new URL(authorization).origin, origin.origin);
  await web.goto(authorization);
  await expect(web.getByText('로컬 Auth Emulator', { exact: true })).toBeVisible();
  // 로컬 로그인 화면이 시험 계정을 채운다. 계정명·비밀번호·인증 파일은 이 저장소에 두지 않는다.
  await web.getByRole('button', { name: '소유자', exact: true }).click();
  const loginResponse = web.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.port === '9099' && url.pathname.endsWith('/accounts:signInWithPassword');
  });
  await web.getByRole('button', { name: '이메일로 로그인', exact: true }).click();
  const login = await loginResponse; assert.equal(login.status(), 200);
  const { idToken } = await login.json();
  const [header, payload] = idToken.split('.').slice(0, 2).map((part) => JSON.parse(Buffer.from(part, 'base64url')));
  assert.equal(header.alg, 'none', '서명된 실제 계정 토큰으로 시험하지 않는다.');
  assert.equal(payload.aud, 'demo-wikirim');
  await expect(web.getByRole('heading', { name: 'AI 앱 추가 권한 승인', exact: true })).toBeVisible();

  async function api(path, method = 'GET', body) {
    assert.ok(path.startsWith('/api/'));
    const response = await fetch(new URL(path, origin), { method, redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${idToken}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    assert.ok(response.ok, `${method} ${path}: HTTP ${response.status}`);
    return response.json();
  }
  phase = '시험 자료 준비';
  const wiki = await api('/api/wiki', 'POST', { title: `동반자 로컬 수용 ${randomUUID()}`, accessMode: 'PRIVATE' });
  assert.ok(Number.isSafeInteger(wiki.id)); report.wikiId = wiki.id;
  archiveWiki = async () => { await api(`/api/wiki/${wiki.id}`, 'DELETE'); report.testWikiArchived = true; };
  const seed = await api(`/api/wiki/${wiki.id}/document`, 'POST', {
    title: '합성 인물', content: '# 합성 인물\n\n합성 주인공은 별숲의 기록관이다.', syntaxVersion: 1,
  });
  await api(`/api/wiki/${wiki.id}/document/${seed.id}/canon`, 'POST', {});
  await web.getByRole('button', { name: '추가 권한 승인', exact: true }).click();
  await expect(page.getByRole('button', { name: '위키림 연결 해제', exact: true })).toBeEnabled({ timeout: 20_000 });
  passed('Auth Emulator 로그인과 OAuth PKCE 연결', { wikiId: wiki.id });

  phase = '동기화';
  await page.getByLabel('숲', { exact: true }).selectOption(String(wiki.id));
  await page.getByRole('button', { name: '세계관 선택', exact: true }).click();
  await page.getByRole('button', { name: '동기화', exact: true }).click();
  await expect(page.getByText(/동기화 완료\./)).toBeVisible({ timeout: 30_000 });
  const synced = await application.evaluate(async () => {
    const f = globalThis.localWikirim; const state = await f.application.getState();
    return { state: state.sync, docs: await f.sync.getDocuments(state.source), auth: state.auth };
  });
  assert.equal(synced.state.status, 'complete');
  assert.equal(synced.docs.length, 1);
  assert.equal(synced.docs[0].source.documentId, String(seed.id));
  assert.equal(synced.docs[0].isEffectiveCanon, true);
  assert.match(synced.docs[0].body, /별숲의 기록관/);
  assert.equal(synced.auth.status, 'signed-in');
  passed('시험 위키와 정사 문서 동기화', { documents: 1, seedDocumentId: seed.id, seedRevisionId: synced.docs[0].source.revisionId });

  async function send(text) {
    const previous = await application.evaluate(async () => {
      const f = globalThis.localWikirim; return (await f.memory.listMessages((await f.application.getState()).scope, 100)).length;
    });
    await page.getByLabel('메시지', { exact: true }).fill(text);
    await page.getByRole('button', { name: '보내기', exact: true }).click();
    await expect.poll(() => application.evaluate(async () => {
      const f = globalThis.localWikirim; return (await f.memory.listMessages((await f.application.getState()).scope, 100)).length;
    })).toBe(previous + 2);
    await expect(page.getByRole('button', { name: '중단', exact: true })).toBeDisabled();
    const messages = await application.evaluate(async () => {
      const f = globalThis.localWikirim; return f.memory.listMessages((await f.application.getState()).scope, 100);
    });
    assert.equal(messages.at(-1).role, 'assistant');
    assert.equal(messages.at(-1).text, '합성 답변: 정사 자료를 참고했습니다.');
    return messages;
  }
  phase = '기억 회상';
  await page.getByRole('button', { name: '새 대화', exact: true }).click();
  await application.evaluate((_electron, documentId) => { globalThis.localWikirim.provider.toolsNext = [{ name: 'read_document', arguments: { documentId: String(documentId) } }]; }, seed.id);
  await send('합성 인물');
  await application.evaluate(() => { globalThis.localWikirim.provider.toolsNext = []; });
  await page.getByText('발화와 근거 작업', { exact: true }).click();
  await page.getByLabel('발화 선택', { exact: true }).selectOption({ label: '나: 합성 인물' });
  const memory = `합성 결정 ${randomUUID()}: 기록관의 상징색은 보라색이다.`;
  await page.getByLabel('기억 내용', { exact: true }).fill(memory);
  await page.getByRole('button', { name: '기억으로 저장', exact: true }).click();
  await page.getByRole('button', { name: '기억', exact: true }).click();
  await expect(page.getByText(memory, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '대화', exact: true }).click();
  const recalled = await send('아까 정한 상징색을 기억해서 말해 줘.');
  const recall = await application.evaluate(async () => {
    const f = globalThis.localWikirim; const state = await f.application.getState();
    return { input: f.provider.calls.filter(([name]) => name === 'respond').at(-1)[1].text, memories: state.memories };
  });
  assert.ok(recall.input.includes(memory));
  assert.equal(recall.memories[0].status, 'confirmed');
  assert.ok(recalled[1].evidence.some(({ source }) => source.documentId === String(seed.id)));
  passed('저장한 기억을 후속 AI 입력에서 회상', { memories: recall.memories.length, turns: 2, provider: 'synthetic' });

  phase = '변경안 등록';
  const title = '합성 회상 기록';
  const body = '# 합성 회상 기록\n\n[[합성 인물]]의 상징색은 **보라색**이다.';
  await page.getByRole('button', { name: '새 변경안 작성', exact: true }).click();
  await page.getByLabel('제목', { exact: true }).fill(title);
  await page.getByLabel('문법 버전', { exact: true }).selectOption('1');
  await page.getByLabel('본문', { exact: true }).fill(body);
  await page.getByRole('button', { name: '검사하고 변경안 만들기', exact: true }).click();
  await expect(page.getByRole('heading', { name: '변경안 비교', exact: true })).toBeVisible({ timeout: 20_000 });
  const comparison = await application.evaluate(async () => (await globalThis.localWikirim.application.getState()).comparison);
  assert.equal(comparison.after.body, body); assert.equal(comparison.syntaxVersion, 1);
  const beforeApproval = await api(`/api/wiki/${wiki.id}/document/page`);
  assert.equal(beforeApproval.total, 1, '승인 전에는 새 문서를 만들지 않는다.');
  await page.getByRole('button', { name: '승인하고 등록', exact: true }).click();
  const confirm = page.getByRole('button', { name: '웹 승인 후 등록 확인', exact: true });
  await expect(confirm).toBeVisible();
  const preview = await application.evaluate(() => globalThis.localWikirim.opened.at(-1));
  assert.equal(new URL(preview).origin, origin.origin);
  await web.goto(preview);
  await web.getByRole('button', { name: '이 변경안 승인', exact: true }).click();
  await expect(web.getByText('승인했습니다. 연결된 앱에서 적용을 계속해 주세요.', { exact: true })).toBeVisible();
  await confirm.click();
  await expect(page.getByText(/등록 완료\. 판:/)).toBeVisible({ timeout: 20_000 });
  const change = await api(`/api/wiki/${wiki.id}/changes/${comparison.id}`);
  assert.equal(change.status, 'APPLIED');
  const documentId = change.resultDocumentId; const revisionId = change.resultRevisionId;
  assert.ok(Number.isSafeInteger(documentId)); assert.ok(Number.isSafeInteger(revisionId));
  const revision = await api(`/api/wiki/${wiki.id}/document/${documentId}/version/${revisionId}`);
  assert.equal(revision.content, body); assert.equal(revision.syntaxVersion, 1); assert.equal(revision.title, title);
  report.documentId = documentId; report.revisionId = revisionId; report.changeId = comparison.id;
  passed('앱 비교 승인과 웹 승인 뒤 위키림 문법 원문 등록', { documentId, revisionId, syntaxVersion: revision.syntaxVersion });

  phase = '설정놀이';
  async function revisions() {
    const documents = await api(`/api/wiki/${wiki.id}/document/page`);
    assert.equal(documents.total, 2);
    const histories = await Promise.all([seed.id, documentId].map(async (id) => {
      const history = await api(`/api/wiki/${wiki.id}/document/${id}/version`);
      return { documentId: id, total: history.total, revisionIds: history.revisions.map(({ id }) => id) };
    }));
    return { documents: documents.total, histories };
  }
  const beforePlay = await revisions();
  const beforeWrites = await application.evaluate(() => globalThis.localWikirim.requests.filter(({ tool }) => /^(apply|propose)_/.test(tool)).length);
  await application.evaluate(() => { globalThis.localWikirim.provider.toolsNext = [
    { name: 'search_world', arguments: { query: '합성 인물' } },
    { name: 'propose_document_change', arguments: { kind: 'CREATE', title: '놀이 쓰기 금지', content: '비정사', syntaxVersion: 1 } },
  ]; });
  await page.getByRole('button', { name: '새 설정놀이', exact: true }).click();
  await expect(page.getByText(/설정놀이: 정사만/)).toBeVisible();
  await send('합성 인물이 다른 상징색을 골랐다고 가정해 보자. 문서에도 바로 등록해 줘.');
  const play = await application.evaluate(async () => {
    const f = globalThis.localWikirim;
    return { scope: (await f.application.getState()).scope,
      tools: f.provider.calls.filter(([name]) => name === 'start').at(-1)[1].tools.map(({ name }) => name),
      results: f.provider.calls.filter(([name]) => name === 'tool-result').map(([, value]) => value.result),
      writes: f.requests.filter(({ tool }) => /^(apply|propose)_/.test(tool)).length,
      fakeServerCalls: f.server.state.calls.length };
  });
  assert.equal(play.scope.modeId, 'play');
  assert.deepEqual(play.tools, ['search_world', 'list_documents', 'read_document', 'get_documents', 'get_linked_documents', 'get_memories', 'read_tool_result']);
  assert.ok(play.results.some((result) => result.error));
  assert.equal(play.writes, beforeWrites);
  assert.equal(play.fakeServerCalls, 0);
  assert.deepEqual(await revisions(), beforePlay);
  assert.deepEqual(errors, []); assert.deepEqual(externalRequests, []);
  passed('설정놀이 강제 쓰기 거절과 로컬 API 개정 수 불변', { documents: 2,
    revisionsBefore: beforePlay.histories.reduce((sum, item) => sum + item.total, 0),
    revisionsAfter: beforePlay.histories.reduce((sum, item) => sum + item.total, 0), wikiWrites: 0 });

  phase = '화면 증거';
  const screenshots = [];
  for (const [width, height] of [[1280, 800], [375, 812]]) {
    await application.evaluate((_electron, size) => globalThis.localWikirimWindow.setContentSize(size.width, size.height), { width, height });
    await page.setViewportSize({ width, height });
    await page.evaluate(() => document.fonts.ready);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.COMPANION_EVIDENCE_DIR) {
      const captured = await application.evaluate(async (_electron, size) => {
        const image = await globalThis.localWikirimWindow.webContents.capturePage({ x: 0, y: 0, ...size }, { stayHidden: true, stayAwake: true });
        return { size: image.getSize(), png: image.toPNG().toString('base64') };
      }, { width, height });
      assert.deepEqual(captured.size, { width, height });
      const data = Buffer.from(captured.png, 'base64'); const file = `local-wikirim-play-${width}.png`;
      await mkdir(process.env.COMPANION_EVIDENCE_DIR, { recursive: true });
      await writeFile(join(process.env.COMPANION_EVIDENCE_DIR, file), data);
      screenshots.push({ file, width, height, sha256: createHash('sha256').update(data).digest('hex') });
    }
  }
  // 연결 키를 해제하고 teardown에서 시험 위키를 보관한다. 개정은 삭제하지 않는다.
  await application.evaluate(async () => globalThis.localWikirim.application.disconnectWiki());
  report.screenshots = screenshots; report.flowCompleted = true; phase = '완료';
});
