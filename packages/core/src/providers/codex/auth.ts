import type { AuthState, LoginChallenge } from '../../contracts/provider.js';
import type { OperationOptions } from '../../contracts/common.js';
import { aborted, CodexError } from './protocol.js';
import type { CodexRpc } from './rpc.js';

type LoginReply = { type: string; loginId: string; authUrl?: string; verificationUrl?: string; userCode?: string };
type Completion = { loginId?: string | null; success: boolean; error?: string | null };
type AccountReply = { account: { type: string; email?: string | null } | null };
interface Attempt { id: string; timer: ReturnType<typeof setTimeout>; detach(): void }

export class CodexAuth {
  private readonly listeners = new Set<(state: AuthState) => void>();
  private attempt: Attempt | undefined;
  private starting = false;
  private early: Completion | undefined;
  private epoch = 0;

  constructor(private readonly rpc: CodexRpc, private readonly timeout = 600_000) {}

  onState(listener: (state: AuthState) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private publish(state: AuthState): AuthState {
    for (const listener of this.listeners) { try { listener(state); } catch { /* 구독자 실패를 연결 실패로 바꾸지 않는다. */ } }
    return state;
  }

  async get(): Promise<AuthState> {
    if (this.attempt) return { status: 'signing-in', loginId: this.attempt.id };
    const result = await this.rpc.request<AccountReply>('account/read', { refreshToken: false });
    if (result.account === null) return { status: 'signed-out' };
    if (result.account.type !== 'chatgpt') return { status: 'error', code: 'auth-mode', message: 'ChatGPT 계정으로 로그인해 주세요.' };
    return { status: 'signed-in', accountLabel: result.account.email ?? 'ChatGPT 계정' };
  }

  async login(method: LoginChallenge['method'], options?: OperationOptions): Promise<LoginChallenge> {
    aborted(options?.signal);
    if (!['browser', 'device-code'].includes(method)) throw new CodexError('auth-mode', '지원하지 않는 로그인 방식입니다.');
    if (this.starting || this.attempt) throw new CodexError('login-active', '이미 로그인이 진행 중입니다.');
    this.starting = true;
    this.epoch++;
    try {
      const result = await this.rpc.request<LoginReply>('account/login/start', { type: method === 'browser' ? 'chatgpt' : 'chatgptDeviceCode' });
      if (result.type !== (method === 'browser' ? 'chatgpt' : 'chatgptDeviceCode')) throw new CodexError('auth-mode', 'ChatGPT 로그인 응답이 아닙니다.');
      const verificationUrl = result.authUrl ?? result.verificationUrl!;
      if (!this.safeUrl(verificationUrl)) {
        await this.rpc.request('account/login/cancel', { loginId: result.loginId });
        throw new CodexError('login-url', '공식 로그인 주소가 아닙니다.');
      }
      const cancel = () => { void this.cancel(result.loginId).catch(() => { /* 해당 세대의 실패는 endAttempt에서 알린다. */ }); };
      options?.signal?.addEventListener('abort', cancel, { once: true });
      this.attempt = { id: result.loginId,
        timer: setTimeout(() => { void this.endAttempt(result.loginId, 'login-timeout').catch(() => {}); }, this.timeout),
        detach: () => options?.signal?.removeEventListener('abort', cancel) };
      this.publish({ status: 'signing-in', loginId: result.loginId });
      if (options?.signal?.aborted) { await this.cancel(result.loginId); aborted(options.signal); }
      const early = this.early;
      this.early = undefined;
      if (early) this.completed(early);
      return { loginId: result.loginId, method, verificationUrl,
        ...(result.userCode === undefined ? {} : { userCode: result.userCode }),
        expiresAt: new Date(Date.now() + this.timeout).toISOString() };
    } finally { this.starting = false; this.early = undefined; }
  }

  private safeUrl(value: string): boolean {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password &&
        ['auth.openai.com', 'auth0.openai.com', 'chatgpt.com'].includes(url.hostname) && !url.port;
    } catch { return false; }
  }

  private clear(): number {
    if (this.attempt) { clearTimeout(this.attempt.timer); this.attempt.detach(); }
    this.attempt = undefined;
    return ++this.epoch;
  }

  async cancel(id: string): Promise<void> {
    await this.endAttempt(id, 'login-cancelled');
  }

  private async endAttempt(id: string, code: 'login-cancelled' | 'login-timeout'): Promise<void> {
    if (this.attempt?.id !== id) return;
    const epoch = this.clear();
    try {
      await this.rpc.request('account/login/cancel', { loginId: id });
      if (epoch === this.epoch) this.publish({ status: 'error', code,
        message: code === 'login-timeout' ? '로그인 시간이 초과되었습니다. 다시 로그인해 주세요.' : '로그인을 취소했습니다.' });
    } catch (error) {
      if (epoch === this.epoch) this.failed(error as Error);
      throw error;
    }
  }

  async logout(): Promise<void> {
    if (this.starting) throw new CodexError('login-active', '로그인 시작이 끝난 뒤 취소해 주세요.');
    const loginId = this.attempt?.id;
    const epoch = this.clear();
    try {
      if (loginId) await this.rpc.request('account/login/cancel', { loginId });
      if (epoch !== this.epoch) return;
      await this.rpc.request('account/logout');
      if (epoch === this.epoch) this.publish({ status: 'signed-out' });
    } catch (error) {
      if (epoch === this.epoch) this.failed(error as Error);
      throw error;
    }
  }

  handle(method: string, params: unknown): void {
    if (method === 'account/login/completed') {
      const completion = params as Completion;
      if (this.starting && !this.attempt) this.early = completion;
      else this.completed(completion);
    }
    if (method === 'account/updated' && !this.attempt && !this.starting) void this.refresh();
  }

  private completed(completion: Completion): void {
    if (!this.attempt || completion.loginId !== this.attempt.id) return;
    this.clear();
    if (completion.success) { void this.refresh(); return; }
    const storageFailure = /keyring|credential stor/i.test(completion.error ?? '');
    this.publish({ status: 'error', code: storageFailure ? 'credential-store-unavailable' : 'login-callback-failed',
      message: storageFailure ? 'OS 인증 저장소를 사용할 수 없습니다. 메모리 인증으로 다시 로그인해 주세요.' : '로그인 콜백을 완료하지 못했습니다. 다시 로그인해 주세요.' });
  }

  private async refresh(): Promise<void> {
    const epoch = this.epoch;
    try {
      const state = await this.get();
      if (epoch === this.epoch) this.publish(state);
    } catch (error) { if (epoch === this.epoch) this.failed(error as Error); }
  }

  failed(error: Error): void {
    this.clear();
    this.publish({ status: 'error', code: error instanceof CodexError ? error.code : 'connection-error', message: 'AI 인증 연결이 종료되었습니다.' });
  }

  close(): void { this.clear(); this.listeners.clear(); }
}
