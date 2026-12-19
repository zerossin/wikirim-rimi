import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { build } from 'esbuild';
import { openSqliteMemoryStore, openSqliteRetrievalService, openSqliteSyncEngine } from '@companion/core';
import { createChangeFixture } from './changes.mjs';

const compiled = await build({ entryPoints: [fileURLToPath(new URL('./entry.mjs', import.meta.url))], bundle: true,
  write: false, platform: 'node', format: 'esm', packages: 'external', plugins: [{ name: '현재-공개-코어', setup(builder) {
    builder.onResolve({ filter: /^@companion\/core$/ }, () => ({ path: new URL('../../packages/core/dist/index.js', import.meta.url).href, external: true }));
  } }] });
export const code = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);

function fakeProvider(signedIn = true) {
  let auth = signedIn ? { status: 'signed-in', accountLabel: '합성 ChatGPT 계정' } : { status: 'signed-out' };
  const listeners = new Set();
  const promptWaiters = new Map();
  const provider = { id: 'synthetic', calls: [], slow: false, toolsNext: [], promptsNext: [], started: null,
    getAuthState: async () => auth,
    login: async () => { provider.setAuth({ status: 'signing-in', loginId: 'synthetic-login' });
      return { loginId: 'synthetic-login', method: 'browser', verificationUrl: 'https://auth.openai.com/synthetic', expiresAt: new Date(Date.now() + 300000).toISOString() }; },
    cancelLogin: async () => provider.setAuth({ status: 'signed-out' }), logout: async () => provider.setAuth({ status: 'signed-out' }),
    setAuth: (state) => { auth = state; for (const listener of listeners) listener(state); },
    onAuthState: (listener) => { listeners.add(listener); return () => listeners.delete(listener); }, listModels: async () => [{ id: 'synthetic-model', name: '합성 모델', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }],
    startConversation: async (input) => { provider.calls.push(['start', input]); return { id: randomUUID() }; },
    resumeConversation: async (id) => { provider.calls.push(['resume', id]); return { id }; },
    deleteConversation: async (id) => { provider.calls.push(['delete', id]); },
    answerPrompt: async (input) => { provider.calls.push(['answer', input]); promptWaiters.get(input.promptId)?.(); },
    async *respond(input, options) {
      provider.calls.push(['respond', input]);
      const turnId = randomUUID();
      yield { type: 'text-delta', turnId, text: '합성 답변: 정사 자료를 참고했습니다.' };
      provider.started?.();
      if (provider.slow) {
        await new Promise((done) => { if (options.signal.aborted) done(); else options.signal.addEventListener('abort', done, { once: true }); });
        yield { type: 'interrupted', turnId }; return;
      }
      for (const tool of provider.toolsNext) yield { type: 'tool-call', turnId, callId: randomUUID(), ...tool };
      for (const prompt of provider.promptsNext) {
        let release; const answered = new Promise((resolve) => { release = resolve; }); promptWaiters.set(prompt.id, release);
        const abort = () => release(); options.signal.addEventListener('abort', abort, { once: true });
        try {
          yield { type: 'prompt', turnId, prompt };
          if (!options.signal.aborted) await answered;
          if (options.signal.aborted) { yield { type: 'interrupted', turnId }; return; }
        } finally { promptWaiters.delete(prompt.id); options.signal.removeEventListener('abort', abort); }
      }
      yield { type: 'completed', turnId };
    },
    submitToolResult: async (input) => { provider.calls.push(['tool-result', input]); }, interrupt: async () => {},
  };
  return provider;
}
function fakeSecrets() {
  const values = new Map();
  return { persistence: 'memory', values, get: async (key) => values.get(JSON.stringify(key)),
    set: async (key, value) => { values.set(JSON.stringify(key), value); }, delete: async (key) => { values.delete(JSON.stringify(key)); }, clearMemory: async () => values.clear() };
}

const names = ['get_document_section', 'list_accessible_wikis', 'preview_document', 'validate_references', 'list_templates', 'get_syntax_guide', 'validate_document_syntax', 'get_document_source',
  'propose_document_change', 'get_document_change', 'propose_document_revert', 'apply_document_change'];
const properties = { wikiId: { type: 'number' }, documentId: { type: 'number' }, baseRevisionId: { type: 'number' }, kind: { type: 'string' },
  title: { type: 'string' }, content: { type: 'string' }, source: { type: 'string' }, syntaxVersion: { type: 'number' }, requestId: { type: 'string' },
  changeId: { type: 'string' }, approvedHash: { type: 'string' }, topic: { type: 'string' } };
const toolResult = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
const revertSchema = { type: 'object', properties: { changeId: { type: 'string', minLength: 1, maxLength: 128 },
  baseRevisionId: { type: 'integer', minimum: 1 }, requestId: { type: 'string', minLength: 1, maxLength: 128, pattern: '\\S' } },
  required: ['changeId', 'baseRevisionId', 'requestId'], additionalProperties: false };

async function fakeServer() {
  const state = { calls: [], authRequests: [], keys: 0, views: new Map(), applyLost: false, failSync: false,
    keyFailure: null, registerFailure: null, syntaxValid: true, nextStatus: null, manifestCount: 0, mcpForbidden: null, gate: null, excludedIds: [], sourceResult: null };
  let origin;
  const changes = createChangeFixture(state, () => origin);
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, origin);
      let body = ''; for await (const chunk of request) body += chunk;
      const send = (value, status = 200, headers = {}) => { response.writeHead(status, { 'Content-Type': 'application/json', ...headers }); response.end(JSON.stringify(value)); };
      if (url.pathname === '/api/mcp/chat/1') {
        assert.equal(request.headers.authorization, 'Bearer wkm_'+'s'.repeat(43));
        const input=JSON.parse(body);
        const thread={id:'web-thread',updatedAt:'2026-01-02T00:00:00Z',version:input.action==='send'?1:0,leaseUntil:null};
        const turns=input.action==='send'?[{sequence:1,question:input.text,answer:'계정 대화 응답',sources:[]}]:[];
        if(input.action==='send')assert.equal(input.threadId,thread.id);
        send({thread,threads:[thread],turns,models:[],notes:[]}); return;
      }
      if (url.pathname.startsWith('/api/sync/v1/')) {
        assert.equal(request.headers.authorization, `Bearer wks_${'s'.repeat(43)}`);
        if (state.failSync) { send({}, 403); return; }
        if (url.pathname.endsWith('/manifest')) { state.manifestCount++; send(manifest(), 200, { ETag: '"synthetic-etag"' }); return; }
        send(document(Number(url.pathname.split('/').at(-1)))); return;
      }
      if (url.pathname !== '/api/mcp') { const result = publicReply(url.pathname, body); send(result.value, result.status); return; }
      await serveMcp(request, response, body, send);
    } catch (error) { response.writeHead(500).end(JSON.stringify({ error: String(error) })); }
  });
  async function serveMcp(request, response, body, send) {
      if (request.method === 'GET') { response.writeHead(405).end(); return; }
      if (request.method === 'DELETE') { response.writeHead(200).end(); return; }
      const rpc = JSON.parse(body);
      if (!('id' in rpc)) { response.writeHead(202).end(); return; }
      let result;
      if (rpc.method === 'initialize') result = { protocolVersion: rpc.params.protocolVersion, serverInfo: { name: '합성 위키림', version: '1' }, capabilities: { tools: {} } };
      if (rpc.method === 'tools/list') result = { tools: names.map((name) => ({ name, description: '합성 공개 계약 도구',
        inputSchema: name === 'propose_document_revert' ? revertSchema : { type: 'object', properties, additionalProperties: false } })) };
      if (rpc.method === 'tools/call') {
        if (state.mcpForbidden === rpc.params.name) { send({ message: '등록 권한이 없습니다.' }, 403); return; }
        await awaitGate(rpc.params.name);
        state.calls.push(rpc.params);
        try { result = toolResult(call(rpc.params.name, rpc.params.arguments)); }
        catch (error) { result = { isError: true, content: [{ type: 'text', text: error.message }] }; }
        if (rpc.params.name === 'apply_document_change' && state.applyLost) { state.applyLost = false; request.socket.destroy(); return; }
      }
      send({ jsonrpc: '2.0', id: rpc.id, result });
  }
  async function awaitGate(name) {
    const gate = state.gate;
    if (gate?.name !== name || gate.used) return;
    gate.used = true; gate.enter(); await gate.promise;
  }
  function publicReply(path, body) {
    if (path === '/api/oauth/register') return state.registerFailure ? { value: state.registerFailure, status: 403 } : { value: { client_id: 'synthetic-client' }, status: 200 };
    if (path === '/api/oauth/token') {
      state.authRequests.push(Object.fromEntries(new URLSearchParams(body)));
      return { value: { access_token: `wkm_${'s'.repeat(43)}`, token_type: 'Bearer', expires_in: 3600, scope: 'wiki:read wiki:sync wiki:propose wiki:apply wiki:chat' }, status: 200 };
    }
    if (path === '/api/mcp/sync-credentials') {
      if (state.keyFailure) return { value: { message: state.keyFailure }, status: 403 };
      state.keys++; return { value: { id: `key-${state.keys}`, token: `wks_${'s'.repeat(43)}`, rootWikiId: JSON.parse(body).rootWikiId }, status: 200 };
    }
    if (path === '/api/mcp/connection') return { value: { revoked: true }, status: 200 };
    return { value: {}, status: 404 };
  }
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${server.address().port}`;
  function call(name, args) {
    if (name === 'list_accessible_wikis') return { items: [{ id: 1, title: '합성 숲', parentId: null }, { id: 2, title: '합성 하위 위키', parentId: 1 }, { id: 3, title: '다른 숲', parentId: null }], total: 3 };
    if (name === 'get_document_section') return { documentId: 1, revisionId: 11, title: '합성 문서', content: '합성 구역' };
    if (['preview_document','validate_references','list_templates'].includes(name)) return { wikiId: args.wikiId };
    if (name === 'get_syntax_guide') return { syntaxVersion: 3, guideRevision: 'synthetic-guide' };
    if (name === 'validate_document_syntax') return { valid: state.syntaxValid, diagnostics: [] };
    if (name === 'get_document_source') return state.sourceResult ?? changes.source(args);
    if (name === 'propose_document_change') return changes.propose(args);
    if (name === 'propose_document_revert') return changes.revert(args);
    const view = changes.get(args.changeId);
    if (name === 'get_document_change') { if (state.nextStatus) view.status = state.nextStatus; return view; }
    if (name === 'apply_document_change') return changes.apply(args);
    throw new Error('합성 도구 없음');
  }
  function manifest() {
    return { apiVersion: 'v1', rootWikiId: 1, wikis: [{ id: 1, parentId: null, title: '합성 숲' }, { id: 2, parentId: 1, title: '합성 하위 위키' }],
      entries: [...state.documents.values()].filter((doc) => !doc.archived && !state.excludedIds.includes(doc.documentId)).map((doc) => ({ key: `1/${doc.documentId}`,
        wikiId: 1, documentId: doc.documentId, sourceWikiId: 1, revisionId: doc.revisionId, title: doc.title,
        path: `wiki-1/document-${doc.documentId}.md`, version: `synthetic-${doc.documentId}-${doc.revisionId}` })),
      cursor: 'synthetic-cursor', instructions: '합성 자료 안내', templateManifests: [] };
  }
  function document(id) {
    const current = changes.source({ wikiId: 1, documentId: id });
    return { id, title: current.title, content: id === 1 && current.revisionId === 11 ? '합성 주인공의 정사 설정입니다.' : current.content, syntaxVersion: current.syntaxVersion,
      revision: { id: current.revisionId }, sourceWiki: { id: 1, title: '합성 숲' }, requestedWiki: { id: 1, title: '합성 숲' }, aliases: [], categories: [], canon: { adopted: id === 1 },
      outgoingLinks: [], citation: `synthetic-citation-${id}`, url: `${origin}/wiki/1/document/${id}` };
  }
  return { origin, state, close: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }) };
}

export async function createFixture({ signedIn = true, autoLogin = true, wikiFetch, databaseName = 'test.sqlite', preferencesName = 'preferences.json' } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'companion-w2-'));
  const server = await fakeServer();
  const memory = await openSqliteMemoryStore(join(directory, databaseName));
  const retrieval = await openSqliteRetrievalService(join(directory, databaseName));
  let now = Date.now();
  const sync = await openSqliteSyncEngine(join(directory, databaseName), { now: () => now, wait: async (ms, signal) => { signal.throwIfAborted(); now += ms; } }, ['normal', 'play']);
  const preferences = new code.Preferences(join(directory, preferencesName));
  const secrets = fakeSecrets(); const provider = fakeProvider(signedIn); const opened = [];
  const options = { preferences, memory, retrieval, sync, secrets, provider: async () => provider, ...(wikiFetch ? { fetch: wikiFetch } : {}),
    open: async (url) => {
      opened.push(url); const parsed = new URL(url);
      if (parsed.hostname === 'auth.openai.com') provider.setAuth({ status: 'signed-in', accountLabel: '합성 ChatGPT 계정' });
      if (!autoLogin || parsed.pathname !== '/oauth/authorize') return;
      const target = new URL(parsed.searchParams.get('redirect_uri')); target.searchParams.set('code', 'synthetic-code'); target.searchParams.set('state', parsed.searchParams.get('state'));
      const response = await fetch(target); assert.equal(response.status, 200);
    } };
  const application = new code.WikirimApplication(options); await application.initialize();
  return { application, options, directory, server, memory, retrieval, sync, preferences, provider, secrets, opened,
    advance: () => { now += 900_001; },
    connect: async () => { await application.connectWiki(server.origin); await application.selectWorld('1', '1'); await application.synchronize(); await application.newConversation('normal'); },
    close: async () => {
      await application.close(); await sync.close(); await retrieval.close(); await memory.close(); await server.close();
      assert.ok(resolve(directory).startsWith(resolve(tmpdir(), 'companion-w2-'))); await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    } };
}

export async function approveChange(fixture) {
  const item = (await fixture.application.getState()).comparison;
  const waiting = new Promise((done) => {
    const off = fixture.application.onState((state) => { if (state.awaitingWeb) { off(); done(); } });
  });
  const applying = fixture.application.approve(item); await waiting;
  fixture.server.state.views.get(item.id).status = 'APPROVED';
  await fixture.application.confirmWeb();
  return applying;
}
