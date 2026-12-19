import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { OAuthConnection, secureEndpoint } from '../../packages/core/dist/auth/oauth.js';

test('HTTP는 localhost와 loopback IP만 허용하고 자격증명·외부 주소는 거절한다', () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    const endpoint = `http://${host}:3000/api/mcp`;
    assert.equal(secureEndpoint(endpoint).href, endpoint);
  }
  for (const endpoint of ['http://wiki.example/api/mcp', 'http://localhost.evil.example/api/mcp',
    'http://192.168.0.1/api/mcp', 'http://user:password@localhost/api/mcp', 'http://localhost/api/mcp#fragment']) {
    assert.throws(() => secureEndpoint(endpoint));
  }
  assert.equal(secureEndpoint('https://wiki.example/api/mcp').protocol, 'https:');
});

function fixture(overrides = {}) {
  const saved = new Map();
  let browser;
  let clock = 1000;
  const calls = [];
  const config = {
    authorizationUrl: 'https://wiki.example/oauth/authorize', tokenUrl: 'https://wiki.example/oauth/token',
    resource: 'https://wiki.example/api/mcp', clientId: 'synthetic-companion', redirectUri: 'http://127.0.0.1:12345/callback',
    scope: { serverId: 'test', accountId: 'account', rootId: 'root', viewId: 'view' },
    secrets: { persistence: 'memory', get: async (key) => saved.get(key.name), set: async (key, value) => { saved.set(key.name, value); },
      delete: async (key) => { saved.delete(key.name); } },
    openBrowser: async (url) => { browser = new URL(url); }, now: () => clock,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return Response.json({ access_token: 'synthetic-token', token_type: 'Bearer', expires_in: 3600, scope: 'wiki:read wiki:sync' });
    }, ...overrides,
  };
  const connection = new OAuthConnection(config);
  return { connection, config, saved, calls, browser: () => browser, advance: (ms) => { clock += ms; },
    callback: (suffix = '') => `${config.redirectUri}?code=synthetic-code&state=${browser.searchParams.get('state')}${suffix}` };
}

test('OAuth PKCE S256, resource, 정확한 콜백과 비밀 저장소를 사용한다', async () => {
  const f = fixture();
  await f.connection.begin(['wiki:read', 'wiki:sync']);
  assert.equal(f.browser().searchParams.get('resource'), f.config.resource);
  assert.equal(f.browser().searchParams.get('code_challenge_method'), 'S256');
  await f.connection.complete(f.callback());
  const body = f.calls[0].init.body;
  assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'), f.browser().searchParams.get('code_challenge'));
  assert.equal(body.get('resource'), f.config.resource);
  assert.equal(f.calls[0].init.redirect, 'error');
  assert.equal(await f.connection.accessToken(['wiki:read']), 'synthetic-token');
  assert.deepEqual(await f.connection.getState(), { status: 'connected', scopes: ['wiki:read', 'wiki:sync'], persistence: 'memory' });
  assert.equal(JSON.stringify(await f.connection.getState()).includes('synthetic-token'), false);
  await assert.rejects(f.connection.complete(f.callback()));
  await assert.rejects(f.connection.accessToken(['wiki:apply']));
  f.advance(3600000);
  assert.equal((await f.connection.getState()).status, 'disconnected');
});

test('state·콜백 위조, 중복 코드, 취소와 만료는 토큰 요청 전에 차단한다', async () => {
  for (const mutate of [
    (url) => url.replace('127.0.0.1', 'localhost'), (url) => url.replace('/callback?', '/other?'),
    (url) => `${url}&state=forged`, (url) => `${url}&code=other`, (url) => `${url}#fragment`,
    (url) => url.replace(/state=.*/, 'state=forged'),
  ]) {
    const f = fixture();
    await f.connection.begin(['wiki:read', 'wiki:sync']);
    await assert.rejects(f.connection.complete(mutate(f.callback())));
    assert.equal(f.calls.length, 0);
  }
  const f = fixture();
  await f.connection.begin(['wiki:read']);
  f.advance(300000);
  await assert.rejects(f.connection.complete(f.callback()), /만료/);
  await f.connection.begin(['wiki:read']);
  f.connection.cancel();
  await assert.rejects(f.connection.complete(f.callback()));
  await f.connection.begin(['wiki:read']);
  await assert.rejects(f.connection.complete(f.callback('&error=access_denied')), /취소/);
  assert.equal(f.calls.length, 0);
});

test('과도한 scope, 잘못된 resource·만료 응답과 비밀 포함 서버 오류를 거절한다', async () => {
  const base = { access_token: 'synthetic-token', token_type: 'Bearer', expires_in: 1, scope: 'wiki:read' };
  for (const result of [{ ...base, scope: 'wiki:read wiki:apply' }, { ...base, resource: 'https://other.example/mcp' },
    { ...base, expires_in: 0 }, { ...base, token_type: 'Basic' }, { ...base, access_token: 'bad\nheader' }]) {
    const f = fixture({ fetch: async () => Response.json(result) });
    await f.connection.begin(['wiki:read']);
    await assert.rejects(f.connection.complete(f.callback()), /로그인을 완료/);
    assert.equal(f.saved.size, 0);
  }
  const f = fixture({ fetch: async () => { throw new Error('synthetic-secret'); } });
  await f.connection.begin(['wiki:read']);
  await assert.rejects(f.connection.complete(f.callback()), (error) => !error.message.includes('synthetic-secret'));
  assert.throws(() => new OAuthConnection({ ...f.config, tokenUrl: 'http://wiki.example/token' }));
});

test('연결 해제와 늦은 로그인 응답 경합은 비밀을 되살리지 않는다', async () => {
  let finish;
  const f = fixture({ fetch: () => new Promise((resolve) => { finish = resolve; }) });
  await f.connection.begin(['wiki:read']);
  const pending = f.connection.complete(f.callback());
  await f.connection.disconnect();
  finish(Response.json({ access_token: 'synthetic-token', token_type: 'Bearer', expires_in: 60 }));
  await assert.rejects(pending);
  assert.equal(f.saved.size, 0);
});

test('저장 도중 연결 해제도 직렬화하며 다른 resource의 저장 토큰을 재사용하지 않는다', async () => {
  const f = fixture();
  let release;
  let started;
  const entered = new Promise((resolve) => { started = resolve; });
  f.config.secrets.set = async (key, value) => {
    started();
    await new Promise((resolve) => { release = resolve; });
    f.saved.set(key.name, value);
  };
  await f.connection.begin(['wiki:read', 'wiki:sync']);
  const pending = f.connection.complete(f.callback());
  await entered;
  const disconnected = f.connection.disconnect();
  release();
  await assert.rejects(pending);
  await disconnected;
  assert.equal(f.saved.size, 0);
  f.saved.set('mcp-token', JSON.stringify({ token: 'synthetic', scopes: ['wiki:read'], expiresAt: 5000,
    resource: 'https://other.example/mcp', clientId: f.config.clientId }));
  assert.equal((await f.connection.getState()).status, 'disconnected');
});

test('비밀 저장 도중 로그인 취소와 AbortSignal은 자격증명을 남기지 않는다', async () => {
  for (const cancelWithSignal of [false, true]) {
    const f = fixture();
    const controller = new AbortController();
    let release;
    let started;
    const entered = new Promise((resolve) => { started = resolve; });
    f.config.secrets.set = async (key, value) => {
      started();
      await new Promise((resolve) => { release = resolve; });
      f.saved.set(key.name, value);
    };
    await f.connection.begin(['wiki:read', 'wiki:sync']);
    const pending = f.connection.complete(f.callback(), controller.signal);
    await entered;
    if (cancelWithSignal) controller.abort();
    else f.connection.cancel();
    release();
    await assert.rejects(pending);
    assert.equal(f.saved.size, 0);
  }
});
