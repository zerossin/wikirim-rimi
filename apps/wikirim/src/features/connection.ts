import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { McpConnection, OAuthConnection } from '@companion/core';
import type { SourceScope, ToolContext, McpToolPolicy } from '@companion/core';
import type { SecretStore } from '@companion/core/electron';
import { positiveId, record, string, structured } from './contracts.js';
import type { WikiChoice } from './contracts.js';
import { serverOrigin } from './links.js';
import type { ConnectionRecord, Preferences } from './preferences.js';

const scopes = ['wiki:read', 'wiki:sync', 'wiki:propose', 'wiki:apply', 'wiki:chat'];

export class ConnectionIssue extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
async function responseIssue(response: Response): Promise<ConnectionIssue> {
  let message = '';
  try { message = String(record(await response.clone().json()).message); } catch { /* 오류 원문을 노출하지 않는다. */ }
  if (message.includes('패스')) return new ConnectionIssue('pass-required', '위키림 개인 패스가 필요합니다.');
  if (message.includes('최대 5개')) return new ConnectionIssue('connection-limit', '연결 수가 초과됐습니다. 위키림 웹에서 사용하지 않는 연결을 해제하세요.');
  if (response.status === 401) return new ConnectionIssue('expired', '위키림 연결이 만료됐습니다. 다시 연결하세요.');
  if (response.status === 403) return new ConnectionIssue('forbidden', '이 작업을 할 권한이 없습니다.');
  if (response.status === 409) return new ConnectionIssue('conflict', '기존 연결 키가 있습니다. 연결을 해제한 뒤 다시 연결하세요.');
  if (response.status === 429) return new ConnectionIssue('limited', '요청 한도에 도달했습니다. 잠시 후 다시 시도하세요.');
  return new ConnectionIssue('network', '위키림 요청을 완료하지 못했습니다.');
}

/** 공개 OAuth와 동기화 키의 앱 연결 수명. 인증 비밀은 main 밖으로 반환하지 않는다. */
export class WikiConnection {
  status: 'disconnected' | 'authorizing' | 'connected' = 'disconnected';
  notice = '';
  wikis: readonly WikiChoice[] = [];
  private oauth: OAuthConnection | undefined;
  private config: ConnectionRecord | null = null;
  private callback: Server | undefined;
  private timeout: ReturnType<typeof setTimeout> | undefined;
  private lifetime = new AbortController();
  private generation = 0;
  private authIssue: ConnectionIssue | undefined;
  private readonly keyRequests = new Map<string, Promise<string>>();
  private mcpIssue: ConnectionIssue | undefined;
  constructor(private readonly options: { preferences: Preferences; secrets: SecretStore; openBrowser: (url: string) => Promise<void>;
    changed: () => void; allowApply?: boolean; fetch?: typeof fetch }) {}

  shared = false;
  get serverUrl(): string { return this.config?.serverUrl ?? ''; }
  get accountId(): string { return this.config?.accountId ?? ''; }
  get connectionId(): string { return this.accountId; }
  private authScope(): SourceScope {
    if (!this.config) throw new Error('위키림에 먼저 연결하세요.');
    return { serverId: this.config.serverUrl, accountId: this.config.accountId, rootId: '_', viewId: '_' };
  }
  private makeOAuth(config: ConnectionRecord): OAuthConnection {
    serverOrigin(config.serverUrl);
    return new OAuthConnection({ authorizationUrl: `${config.serverUrl}/oauth/authorize`, tokenUrl: `${config.serverUrl}/api/oauth/token`,
      resource: config.serverUrl === process.env.RIMI_F1_ORIGIN ? "http://localhost:3000/api/mcp" : `${config.serverUrl}/api/mcp`, clientId: config.clientId, redirectUri: config.redirectUri,
      scope: this.authScope(), secrets: this.options.secrets, openBrowser: this.options.openBrowser,
      fetch: async (url, init) => {
        const response = await (this.options.fetch ?? fetch)(url, { ...init, signal: this.lifetime.signal });
        if (!response.ok) this.authIssue = await responseIssue(response);
        return response;
      } });
  }
  async restore(): Promise<void> {
    const config = this.options.preferences.data.connection;
    if (!config) return;
    this.config = config;
    this.oauth = this.makeOAuth(config);
    if ((await this.oauth.getState()).status !== 'connected') {
      this.notice = '저장된 연결이 만료됐습니다. 다시 연결하세요.';
      return;
    }
    this.shared = (await this.oauth.getState()).scopes.includes('wiki:chat');
    this.status = 'connected';
    try { await this.loadWikis(); }
    catch (error) { this.notice = this.describe(error); }
  }
  async begin(server: string): Promise<void> {
    if (this.status === 'connected') throw new Error('기존 위키림 연결을 먼저 해제하세요.');
    this.cancel();
    const generation = this.generation;
    const origin = serverOrigin(server);
    const path = `/companion/${randomUUID()}`;
    const callback = createServer((request, response) => {
      const url = new URL(request.url ?? '/', redirectUri);
      if (request.method !== 'GET' || url.pathname !== path || request.headers.host !== new URL(redirectUri).host) {
        response.writeHead(404).end(); return;
      }
      void this.finish(url.href, generation).then(() => {
        response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).end('위키림 앱에서 연결 결과를 확인하세요.');
      }).catch(() => { response.writeHead(400).end('연결 결과를 앱에서 확인하세요.'); });
    });
    this.callback = callback;
    await new Promise<void>((resolve, reject) => { callback.once('error', reject); callback.listen(0, '127.0.0.1', resolve); });
    const address = callback.address();
    if (!address || typeof address === 'string') throw new Error('로그인 응답을 받을 수 없습니다.');
    const redirectUri = `http://127.0.0.1:${address.port}${path}`;
    try {
      const response = await (this.options.fetch ?? fetch)(`${origin}/api/oauth/register`, { method: 'POST', redirect: 'error',
        signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(30_000)]), headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: '리미 데스크톱', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }) });
      if (!response.ok) throw await responseIssue(response);
      const result = record(await response.json());
      if (generation !== this.generation) return;
      this.config = { serverUrl: origin, accountId: randomUUID(), clientId: string(result.client_id, 256), redirectUri, rootIds: [] };
      this.oauth = this.makeOAuth(this.config);
      this.options.preferences.data.connection = this.config;
      await this.options.preferences.save();
      if (generation !== this.generation) return;
      this.status = 'authorizing';
      this.authIssue = undefined;
      this.notice = '브라우저에서 위키림 연결을 승인하세요.';
      this.timeout = setTimeout(() => {
        if (this.status !== 'authorizing') return;
        this.cancel(); this.notice = '로그인 시간이 만료됐습니다. 다시 연결하세요.'; this.options.changed();
      }, 300_000);
      await this.oauth.begin(this.options.allowApply ? scopes : scopes.filter(s=>s!=='wiki:apply'));
      this.options.changed();
    } catch (error) {
      if (generation === this.generation) { this.cancel(); this.notice = this.describe(error); this.options.changed(); }
      throw new Error(this.notice || '연결을 시작하지 못했습니다.');
    }
  }
  private async finish(url: string, generation: number): Promise<void> {
    if (generation !== this.generation || !this.oauth) throw new Error('종료된 연결입니다.');
    try {
      await this.oauth.complete(url, this.lifetime.signal);
      if (generation !== this.generation) return;
      this.shared = true;
      this.status = 'connected';
      try {
        await this.loadWikis();
        this.notice = this.wikis.length ? '연결됐습니다. 사용할 숲을 선택하세요.' : '사용할 수 있는 숲이 없습니다.';
      } catch { this.notice = '로그인됐지만 숲 목록을 불러오지 못했습니다. 설정에서 숲 목록을 다시 불러오세요.'; }
    } catch (error) {
      if (generation !== this.generation) return;
      this.status = 'disconnected';
      this.notice = new URL(url).searchParams.get('error') === 'access_denied' ? '위키림 로그인이 취소됐습니다.' : this.describe(this.authIssue ?? error);
    } finally { if (generation === this.generation) this.closeCallback(); this.options.changed(); }
  }
  private closeCallback(): void {
    clearTimeout(this.timeout);
    this.callback?.close();
    this.callback = undefined;
  }
  cancel(): void {
    this.generation++;
    this.lifetime.abort(); this.lifetime = new AbortController();
    this.oauth?.cancel(); this.closeCallback();
    if (this.status === 'authorizing') this.status = 'disconnected';
    this.notice = '위키림 연결을 취소했습니다.';
  }
  async disconnect(): Promise<void> {
    if (!this.oauth) { this.cancel(); return; }
    if ((await this.oauth.getState()).status === 'connected') await this.request('/api/mcp/connection', 'DELETE', undefined, []);
    this.cancel();
    await Promise.allSettled(this.keyRequests.values());
    const config = this.config;
    if (config) for (const rootId of config.rootIds) await this.options.secrets.delete({ scope: {
      serverId: config.serverUrl, accountId: config.accountId, rootId, viewId: rootId }, name: 'sync-key' });
    if (config) for (const name of ['rimi-api','rimi-chatgpt'] as const)
      await this.options.secrets.delete({scope:this.authScope(),name});
    await this.oauth.disconnect();
    this.status = 'disconnected'; this.wikis = [];
    this.options.preferences.data.connection = null;
    await this.options.preferences.save();
    this.notice = '위키림 연결을 해제했습니다. 로컬 대화 기록은 남아 있습니다.';
    this.options.changed();
  }
  describe(error: unknown): string {
    return error instanceof ConnectionIssue ? error.message : '위키림 연결을 완료하지 못했습니다. 다시 시도하세요.';
  }
  async request(path: string, method: string, body?: object, required: readonly string[] = ['wiki:sync']): Promise<Record<string, unknown>> {
    const token = await this.oauth?.accessToken(required);
    if (!token || !this.config) throw new ConnectionIssue('expired', '위키림에 다시 연결하세요.');
    const response = await (this.options.fetch ?? fetch)(`${this.config.serverUrl}${path}`, { method, redirect: 'error',
      signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(path.startsWith('/api/mcp/chat/') ? 135_000 : 30_000)]),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!response.ok) throw await responseIssue(response);
    return record(await response.json());
  }
  async syncToken(scope: SourceScope): Promise<string> {
    this.assertSource(scope);
    const pending = this.keyRequests.get(scope.rootId);
    if (pending) return pending;
    const request = this.acquireSyncToken(scope).finally(() => { this.keyRequests.delete(scope.rootId); });
    this.keyRequests.set(scope.rootId, request);
    return request;
  }
  private async acquireSyncToken(scope: SourceScope): Promise<string> {
    const generation = this.generation;
    const key = { scope: { ...scope, viewId: scope.rootId }, name: 'sync-key' as const };
    const existing = await this.options.secrets.get(key);
    if (existing) return existing;
    const result = await this.request('/api/mcp/sync-credentials', 'POST', { rootWikiId: Number(scope.rootId), label: 'Companion' });
    if (generation !== this.generation) throw new Error('연결이 바뀌었습니다.');
    const token = string(result.token, 256);
    if (!/^wks_[\w-]{43}$/.test(token) || positiveId(result.rootWikiId) !== scope.rootId) throw new Error('동기화 키를 확인할 수 없습니다.');
    this.config = { ...this.config!, rootIds: [...new Set([...this.config!.rootIds, scope.rootId])] };
    this.options.preferences.data.connection = this.config;
    await this.options.preferences.save();
    if (generation !== this.generation) throw new Error('연결이 바뀌었습니다.');
    await this.options.secrets.set(key, token);
    if (generation !== this.generation) { await this.options.secrets.delete(key); throw new Error('연결이 바뀌었습니다.'); }
    return token;
  }
  assertSource(scope: SourceScope): void {
    if (this.status !== 'connected' || scope.serverId !== this.serverUrl || scope.accountId !== this.accountId) throw new Error('현재 로그인한 위키림 범위가 아닙니다.');
  }
  createMcp(source: SourceScope, isCurrent: (context: ToolContext) => boolean): McpConnection {
    this.assertSource(source);
    return new McpConnection({ endpoint: `${this.serverUrl}/api/mcp`, connectionId: this.connectionId, source,
      accessToken: async (required) => { const token = await this.oauth?.accessToken(required); if (!token) throw new Error('다시 연결하세요.'); return token; },
      isCurrent, onUnauthorized: async () => { this.notice = '위키림 연결이 만료됐습니다. 다시 연결하세요.'; this.status = 'disconnected'; this.options.changed(); },
      fetch: async (url, init) => {
        this.mcpIssue = undefined;
        const response = await (this.options.fetch ?? fetch)(url, init);
        if (response.status === 401 || response.status === 403) this.mcpIssue = await responseIssue(response);
        return response;
      } });
  }
  denied(): boolean { return this.mcpIssue?.code === 'forbidden' || this.mcpIssue?.code === 'expired'; }
  async loadWikis(): Promise<void> {
    const source = this.authScope();
    const remote = this.createMcp(source, () => this.status === 'connected');
    try {
      await remote.connect();
      const policy: McpToolPolicy = { name: 'list_accessible_wikis', modes: ['normal'], execution: 'user-only', approval: 'none',
        requiredScopes: ['wiki:read'], bindInput: () => ({}) };
      const [tool] = await remote.tools([policy]);
      const context: ToolContext = { connectionId: this.connectionId, scope: { source, conversationId: '_', branchId: '_', modeId: 'normal' }, actor: 'user' };
      const result = structured(await tool!.execute({}, context));
      if (!Array.isArray(result.items) || result.items.length > 1000 || result.total !== result.items.length) throw new Error('완전한 숲 목록이 필요합니다.');
      this.wikis = result.items.map((item) => { const wiki = record(item); return { id: positiveId(wiki.id), title: string(wiki.title, 120),
        parentId: wiki.parentId == null ? null : positiveId(wiki.parentId) }; });
    } finally { await remote.close(); }
  }
  close(): void { this.cancel(); }
}
