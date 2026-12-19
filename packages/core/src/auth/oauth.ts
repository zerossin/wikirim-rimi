import { createHash, randomBytes } from 'node:crypto';
import type { SourceScope } from '../contracts/common.js';
import type { SecretStore } from '../electron/secrets.js';

export interface OAuthConfig {
  readonly authorizationUrl: string;
  readonly tokenUrl: string;
  readonly resource: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scope: SourceScope;
  readonly secrets: SecretStore;
  readonly openBrowser: (url: string) => Promise<void>;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

interface Credential { token: string; scopes: string[]; expiresAt: number; resource: string; clientId: string }
interface Attempt { state: string; verifier: string; scopes: string[]; expiresAt: number }

/** 네트워크 주소는 main의 연결 설정만 받는다. 리디렉션으로 비밀을 다른 곳에 보내지 않는다. */
export function secureEndpoint(value: string): URL {
  const url = new URL(value);
  if (url.username || url.password || url.hash || (url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('안전한 연결 주소가 필요합니다.');
  }
  return url;
}

/** main 전용. 반환하는 연결 상태에는 토큰과 PKCE 비밀을 넣지 않는다. */
export class OAuthConnection {
  private pending: Attempt | undefined;
  private generation = 0;
  private storeQueue: Promise<unknown> = Promise.resolve();
  private readonly config: OAuthConfig;
  private readonly now: () => number;
  private readonly request: typeof fetch;

  constructor(config: OAuthConfig) {
    for (const address of [config.authorizationUrl, config.tokenUrl, config.resource, config.redirectUri]) secureEndpoint(address);
    if (new URL(config.redirectUri).search) throw new Error('콜백 주소에는 쿼리를 지정할 수 없습니다.');
    this.config = { ...config, scope: { ...config.scope } };
    this.now = config.now ?? Date.now;
    this.request = config.fetch ?? fetch;
  }

  async begin(scopes: readonly string[]): Promise<void> {
    if (!scopes.length || scopes.some((scope) => !/^[\w:.-]+$/.test(scope))) throw new Error('요청 권한이 잘못되었습니다.');
    const attempt = { state: randomBytes(32).toString('base64url'), verifier: randomBytes(32).toString('base64url'),
      scopes: [...new Set(scopes)], expiresAt: this.now() + 300_000 };
    this.generation++;
    this.pending = attempt;
    const url = new URL(this.config.authorizationUrl);
    const params = { response_type: 'code', client_id: this.config.clientId, redirect_uri: this.config.redirectUri,
      resource: this.config.resource, scope: attempt.scopes.join(' '), state: attempt.state,
      code_challenge: createHash('sha256').update(attempt.verifier).digest('base64url'), code_challenge_method: 'S256' };
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    try { await this.config.openBrowser(url.href); } catch {
      if (this.pending === attempt) this.cancel();
      throw new Error('로그인 화면을 열 수 없습니다.');
    }
  }

  cancel(): void { this.pending = undefined; this.generation++; }

  async complete(callback: string, signal?: AbortSignal): Promise<void> {
    const attempt = this.pending;
    const url = new URL(callback);
    const redirect = new URL(this.config.redirectUri);
    if (!attempt || url.origin !== redirect.origin || url.pathname !== redirect.pathname || url.hash ||
      url.username || url.password || url.searchParams.getAll('state').length !== 1 ||
      url.searchParams.get('state') !== attempt.state) throw new Error('로그인 응답을 확인할 수 없습니다.');
    this.pending = undefined; // 유효한 콜백은 실패해도 재사용하지 않는다.
    if (this.now() >= attempt.expiresAt) throw new Error('로그인 시간이 만료되었습니다.');
    if (url.searchParams.has('error')) throw new Error('로그인이 취소되었거나 거절되었습니다.');
    if (url.searchParams.getAll('code').length !== 1 || !url.searchParams.get('code')) throw new Error('로그인 코드가 없습니다.');
    const generation = this.generation;
    try {
      const response = await this.request(this.config.tokenUrl, { method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', client_id: this.config.clientId,
          redirect_uri: this.config.redirectUri, resource: this.config.resource,
          code: url.searchParams.get('code')!, code_verifier: attempt.verifier }), signal: signal ?? null });
      if (!response.ok) throw new Error();
      const result = await response.json() as Record<string, unknown>;
      const credential = this.credentialOf(result, attempt.scopes);
      if (generation !== this.generation || signal?.aborted) throw new Error();
      await this.mutateStore(async () => {
        if (generation !== this.generation) throw new Error();
        signal?.throwIfAborted();
        await this.config.secrets.set({ scope: this.config.scope, name: 'mcp-token' }, JSON.stringify(credential));
        if (generation !== this.generation || signal?.aborted) {
          await this.config.secrets.delete({ scope: this.config.scope, name: 'mcp-token' });
          throw new Error();
        }
      });
      if (generation !== this.generation) throw new Error();
    } catch { throw new Error('로그인을 완료할 수 없습니다. 다시 연결해 주세요.'); }
  }

  private credentialOf(result: Record<string, unknown>, requested: string[]): Credential {
    if (typeof result.access_token !== 'string' || !result.access_token || /[\r\n]/.test(result.access_token) ||
      result.token_type !== 'Bearer' || typeof result.expires_in !== 'number' ||
      !Number.isFinite(result.expires_in) || result.expires_in <= 0 ||
      (result.resource !== undefined && result.resource !== this.config.resource)) throw new Error();
    const scopes = typeof result.scope === 'string' ? result.scope.split(' ').filter(Boolean) : requested;
    if (scopes.some((scope) => !requested.includes(scope)) || requested.some((scope) => !scopes.includes(scope))) throw new Error();
    return { token: result.access_token, scopes, expiresAt: this.now() + result.expires_in * 1000,
      resource: this.config.resource, clientId: this.config.clientId };
  }

  private mutateStore<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.storeQueue.then(operation);
    this.storeQueue = next.catch(() => {});
    return next;
  }

  private async credential(): Promise<Credential | undefined> {
    await this.storeQueue;
    const value = await this.config.secrets.get({ scope: this.config.scope, name: 'mcp-token' });
    if (!value) return undefined;
    try {
      const data = JSON.parse(value) as Credential;
      if (typeof data.token !== 'string' || !data.token || /[\r\n]/.test(data.token) ||
        !Array.isArray(data.scopes) || !data.scopes.every((scope) => typeof scope === 'string') ||
        !Number.isFinite(data.expiresAt) || this.now() >= data.expiresAt ||
        data.resource !== this.config.resource || data.clientId !== this.config.clientId) return undefined;
      return data;
    } catch { return undefined; }
  }

  async getState(): Promise<{ status: 'connected' | 'disconnected'; scopes: readonly string[]; persistence: SecretStore['persistence'] }> {
    const credential = await this.credential();
    return { status: credential ? 'connected' : 'disconnected', scopes: credential?.scopes ?? [], persistence: this.config.secrets.persistence };
  }

  /** main의 MCP 전송에서만 사용한다. renderer나 모델에 노출하지 않는다. */
  async accessToken(requiredScopes: readonly string[] = []): Promise<string> {
    const credential = await this.credential();
    if (!credential || requiredScopes.some((scope) => !credential.scopes.includes(scope))) throw new Error('연결 권한을 다시 확인해 주세요.');
    return credential.token;
  }

  async disconnect(): Promise<void> {
    this.cancel();
    await this.mutateStore(async () => {
      await this.config.secrets.delete({ scope: this.config.scope, name: 'mcp-token' });
      await this.config.secrets.delete({ scope: this.config.scope, name: 'sync-key' });
    });
  }
}
