import { SyncRequestError } from '@companion/core';
import type { OperationOptions } from '@companion/core';

/** main에서 자격증명을 매번 얻고, 다른 서버로의 리디렉션은 허용하지 않는다. */
export class WikirimHttp {
  private readonly origin: string;

  constructor(serverUrl: string, private readonly token: () => Promise<string>,
    private readonly request: typeof fetch = fetch, private readonly now: () => number = Date.now) {
    const url = new URL(serverUrl);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local))
      || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('서버 주소가 올바르지 않습니다.');
    this.origin = url.origin;
  }

  async get(path: string, options?: OperationOptions, etag?: string): Promise<Response> {
    if (!path.startsWith('/api/sync/v1/')) throw new Error('허용되지 않은 API 경로입니다.');
    const signal = options?.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000);
    signal.throwIfAborted();
    const token = await this.token();
    signal.throwIfAborted();
    if (!token || /[\r\n]/.test(token)) throw new Error('동기화 연결 키가 필요합니다.');
    const headers = new Headers({ Authorization: `Bearer ${token}`, Accept: 'application/json' });
    if (etag) headers.set('If-None-Match', etag);
    const response = await this.request(this.origin + path, { headers, signal, redirect: 'error', credentials: 'omit' });
    if (response.status === 304 || response.ok) return response;
    const retry = response.headers.get('Retry-After');
    const retryAt = retry === null ? undefined : /^\d+$/.test(retry) ? this.now() + Number(retry) * 1000 : Date.parse(retry);
    throw new SyncRequestError(response.status, Number.isFinite(retryAt) ? retryAt : undefined);
  }
}
