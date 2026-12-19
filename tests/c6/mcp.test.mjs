import { test } from 'node:test';
import assert from 'node:assert/strict';
import { McpConnection } from '../../packages/core/dist/tools/mcp.js';
import { ApprovalLedger, createToolRegistry } from '../../packages/core/dist/tools/registry.js';

function fixture({ sse = false, unauthorized = false, changeDuringCall = false, repeatingCursor = false, duplicateTool = false } = {}) {
  const source = { serverId: 'server', accountId: 'account', rootId: 'root', viewId: 'view' };
  const context = { connectionId: 'connection', actor: 'model', scope: { source,
    conversationId: 'chat', branchId: 'main', modeId: 'normal' } };
  const calls = [];
  const scopes = [];
  let current = true;
  let revoked = 0;
  let token = 'synthetic-token';
  const policy = (name, execution = 'model') => ({ name, modes: ['normal'], execution,
    approval: execution === 'model' ? 'none' : 'required', requiredScopes: ['wiki:read'],
    bindInput: (input, ctx) => ({ ...input, wikiId: ctx.scope.source.viewId }) });
  const names = duplicateTool ? ['read', 'read'] : ['read', 'apply'];
  const pagination = repeatingCursor ? { nextCursor: 'same-cursor' } : {};
  const config = { endpoint: 'https://wiki.example/api/mcp', connectionId: 'connection', source,
    accessToken: async (required) => { scopes.push(required); return token; },
    isCurrent: () => current, onUnauthorized: async () => { revoked++; },
    fetch: async (url, init) => {
      if (init.method === 'GET') return new Response(null, { status: 405 });
      const body = JSON.parse(init.body);
      calls.push({ url: String(url), init, body });
      if (unauthorized) return new Response(null, { status: 401 });
      if (!('id' in body)) return new Response(null, { status: 202 });
      let result;
      if (body.method === 'initialize') result = { protocolVersion: body.params.protocolVersion,
        serverInfo: { name: 'synthetic', version: '1.0.0' }, capabilities: { tools: {} } };
      else if (body.method === 'tools/list') result = { ...pagination,
        tools: names.map((name) => ({ name,
        description: '합성 MCP 도구', inputSchema: { type: 'object', properties: { wikiId: { type: 'string' } } },
        annotations: { readOnlyHint: true } })) };
      else if (body.method === 'tools/call') {
        if (changeDuringCall) current = false;
        result = { content: [{ type: 'text', text: '합성 응답' }], structuredContent: { ok: true } };
      } else throw new Error(`예상하지 못한 요청 ${body.method}`);
      const rpc = { jsonrpc: '2.0', id: body.id, result };
      if (sse && body.method === 'tools/call') return new Response(`event: message\ndata: ${JSON.stringify(rpc)}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
      return Response.json(rpc, { headers: body.method === 'initialize' ? { 'Mcp-Session-Id': 'synthetic-session' } : {} });
    },
  };
  return { config, context, calls, scopes, policy, revoked: () => revoked, setToken: (value) => { token = value; },
    switchContext: () => { current = false; } };
}

for (const sse of [false, true]) test(`MCP 초기화·세션·${sse ? 'SSE' : 'JSON'} 응답과 현재 대상 결속`, async () => {
  const f = fixture({ sse });
  const connection = new McpConnection(f.config);
  try {
    await connection.connect();
    const tools = await connection.tools([f.policy('read'), f.policy('apply', 'user-only')]);
    const registry = createToolRegistry({ modes: [{ id: 'normal', allowDocumentChanges: true }],
      currentContext: () => f.context, isAllowed: () => true, approvals: new ApprovalLedger(), documentChangeTools: ['apply'] });
    tools.forEach((tool) => registry.register(tool));
    assert.deepEqual(registry.listForModel(f.context).map((tool) => tool.name), ['read']);
    f.setToken('synthetic-token-2');
    const result = await registry.executeModel('read', { wikiId: 'forged' }, f.context);
    assert.equal(result.structuredContent.ok, true);
    const call = f.calls.find((call) => call.body.method === 'tools/call');
    assert.equal(call.body.params.arguments.wikiId, 'view');
    assert.equal(call.init.headers.get('Authorization'), 'Bearer synthetic-token-2');
    assert.equal(call.init.headers.get('Mcp-Session-Id'), 'synthetic-session');
    assert.equal(call.init.redirect, 'error');
    assert.equal(JSON.stringify(call.body).includes('synthetic-token'), false);
    await new Promise(setImmediate);
    assert.equal(f.calls.some((call) => call.body.method === 'notifications/cancelled'), false);
    assert.ok(f.scopes.some((scopes) => scopes.includes('wiki:read')));
    const count = f.calls.length;
    f.switchContext();
    await assert.rejects(registry.executeModel('read', {}, f.context));
    assert.equal(f.calls.length, count);
  } finally { await connection.close(); }
});

test('MCP 인증 거절은 연결 무효화로 전달하고 서버 원문은 오류에 넣지 않는다', async () => {
  const f = fixture({ unauthorized: true });
  const connection = new McpConnection(f.config);
  try {
    await assert.rejects(connection.connect(), /도구 서버에 연결/);
    assert.equal(f.revoked(), 1);
  } finally { await connection.close(); }
});

test('MCP 연결 범위 위조·응답 중 전환·연결 해제 후 실행을 차단한다', async () => {
  const f = fixture({ changeDuringCall: true });
  const connection = new McpConnection(f.config);
  await connection.connect();
  const [tool] = await connection.tools([f.policy('read')]);
  const forged = { ...f.context, connectionId: 'forged' };
  await assert.rejects(tool.execute({}, forged));
  await assert.rejects(tool.execute({}, f.context), /결과를 확인/);
  await connection.close();
  await assert.rejects(tool.execute({}, f.context));
});

test('서버에 없는 허용 도구는 조용히 누락하지 않고 실패한다', async () => {
  const f = fixture();
  const connection = new McpConnection(f.config);
  try {
    await connection.connect();
    await assert.rejects(connection.tools([f.policy('missing')]), /필수 도구/);
    const optional = await connection.tools([{ ...f.policy('missing'), optional: true }, f.policy('read')]);
    assert.deepEqual(optional.map(tool => tool.name), ['read']);
  } finally { await connection.close(); }
});

test('도구 목록의 중복 이름과 반복 페이지는 실패한다', async () => {
  for (const options of [{ repeatingCursor: true }, { duplicateTool: true }]) {
    const f = fixture(options);
    const connection = new McpConnection(f.config);
    try {
      await connection.connect();
      await assert.rejects(connection.tools([f.policy('read')]));
      assert.ok(f.calls.length <= 4);
    } finally { await connection.close(); }
  }
});

test('전송 헤더용 자격증명을 기다리는 동안 문맥이 바뀌면 요청을 보내지 않는다', async () => {
  const f = fixture();
  const gate = pauseCredentials(f);
  const connection = new McpConnection(f.config);
  try {
    await connection.connect();
    const [tool] = await connection.tools([f.policy('read')]);
    gate.arm();
    const pending = tool.execute({}, f.context);
    await gate.ready;
    f.switchContext();
    gate.release();
    await assert.rejects(pending);
    assert.equal(f.calls.some((call) => call.body.method === 'tools/call'), false);
  } finally { await connection.close(); }
});

function pauseCredentials(f) {
  let release;
  let entered;
  let armed = false;
  let reads = 0;
  const ready = new Promise((resolve) => { entered = resolve; });
  const readToken = f.config.accessToken;
  f.config.accessToken = async (scopes) => {
    reads++;
    if (armed && reads === 1) {
      armed = false;
      entered();
      await new Promise((resolve) => { release = resolve; });
    }
    return readToken(scopes);
  };
  return { ready, release: () => release(), arm: () => { reads = 0; armed = true; } };
}

for (const invalidateContext of [false, true]) test(`자격증명 조회 중 취소 후 문맥 ${invalidateContext ? '무효화' : '유지'} 시 지연 전송을 차단한다`, async () => {
  const f = fixture();
  const gate = pauseCredentials(f);
  const connection = new McpConnection(f.config);
  const controller = new AbortController();
  try {
    await connection.connect();
    const [tool] = await connection.tools([f.policy('read')]);
    gate.arm();
    const pending = tool.execute({}, f.context, { signal: controller.signal });
    await gate.ready;
    controller.abort();
    await assert.rejects(pending);
    if (invalidateContext) f.switchContext();
    gate.release();
    await new Promise(setImmediate);
    assert.equal(f.calls.filter((call) => call.body.method === 'tools/call').length, 0);
  } finally { await connection.close(); }
});

test('SDK 시간 초과로 끝난 요청은 늦은 자격증명 응답 뒤에도 전송되지 않는다', async (t) => {
  const f = fixture();
  const gate = pauseCredentials(f);
  const connection = new McpConnection(f.config);
  try {
    await connection.connect();
    const [tool] = await connection.tools([f.policy('read')]);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    gate.arm();
    const pending = tool.execute({}, f.context);
    await gate.ready;
    const rejected = assert.rejects(pending);
    t.mock.timers.tick(30_000);
    await rejected;
    gate.release();
    await new Promise(setImmediate);
    assert.equal(f.calls.filter((call) => call.body.method === 'tools/call').length, 0);
  } finally {
    t.mock.timers.reset();
    await connection.close();
  }
});

test('동시 요청은 서로의 scope와 취소 수명을 물려받지 않는다', async () => {
  const f = fixture();
  const gate = pauseCredentials(f);
  const connection = new McpConnection(f.config);
  const controller = new AbortController();
  try {
    await connection.connect();
    const [read, other] = await connection.tools([f.policy('read'), { ...f.policy('apply'), requiredScopes: ['wiki:apply'] }]);
    f.scopes.length = 0;
    gate.arm();
    const pending = read.execute({}, f.context, { signal: controller.signal });
    await gate.ready;
    await other.execute({}, f.context);
    assert.deepEqual(f.scopes, [['wiki:apply']]);
    controller.abort();
    await assert.rejects(pending);
    gate.release();
    await new Promise(setImmediate);
    assert.deepEqual(f.calls.filter((call) => call.body.method === 'tools/call').map((call) => call.body.params.name), ['apply']);
  } finally { await connection.close(); }
});

for (const phase of ['connect', 'list']) test(`${phase} 자격증명 조회 중 취소도 지연 전송을 차단한다`, async () => {
  const f = fixture();
  const gate = pauseCredentials(f);
  const connection = new McpConnection(f.config);
  const controller = new AbortController();
  try {
    if (phase === 'list') await connection.connect();
    gate.arm();
    const pending = phase === 'connect' ? connection.connect({ signal: controller.signal })
      : connection.tools([f.policy('read')], { signal: controller.signal });
    await gate.ready;
    controller.abort();
    await assert.rejects(pending);
    gate.release();
    await new Promise(setImmediate);
    const method = phase === 'connect' ? 'initialize' : 'tools/list';
    assert.equal(f.calls.some((call) => call.body.method === method), false);
  } finally { await connection.close(); }
});

test('이미 시작한 HTTP 전송에도 해당 요청의 취소 신호를 전달한다', async () => {
  const f = fixture();
  const request = f.config.fetch;
  let entered;
  let networkSignal;
  const ready = new Promise((resolve) => { entered = resolve; });
  f.config.fetch = async (url, init) => {
    if (init.method === 'POST' && JSON.parse(init.body).method === 'tools/call') {
      networkSignal = init.signal;
      entered();
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      });
    }
    return request(url, init);
  };
  const connection = new McpConnection(f.config);
  const controller = new AbortController();
  try {
    await connection.connect();
    const [tool] = await connection.tools([f.policy('read')]);
    const pending = tool.execute({}, f.context, { signal: controller.signal });
    await ready;
    assert.equal(networkSignal.aborted, false);
    controller.abort();
    await assert.rejects(pending);
    assert.equal(networkSignal.aborted, true);
  } finally { await connection.close(); }
});
