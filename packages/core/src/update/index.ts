import { trustedRelease } from './signature.js';
import electronUpdater from 'electron-updater';

export interface UpdateState {
  readonly phase: 'disabled' | 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'installing' | 'recovering' | 'recovery-failed' | 'error';
  readonly message: string;
  readonly version?: string;
}
export type RestartResult = 'blocked' | 'requested' | 'failed';

/** main 전용. 렌더러에는 updater와 feed를 노출하지 않는다. */
export interface UpdateEngine {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowDowngrade: boolean;
  on(event: string, listener: (...args: never[]) => void): unknown;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(silent: boolean, forceRunAfter: boolean): void;
}

/** 대화·동기화·적용은 beginActivity의 해제 함수를 완료까지 보유한다. */
export class UpdateController {
  private current: UpdateState;
  private activities = 0;
  private installing = false;
  private recovery: Promise<void> | undefined;
  private readonly listeners = new Set<(state: UpdateState) => void>();

  constructor(private readonly engine: UpdateEngine | undefined, enabled: boolean, private readonly prepareRestart: () => Promise<void>,
    private readonly recoverRestart: () => Promise<void> = async () => {}, private readonly releaseKey?: string) {
    this.current = enabled && engine ? { phase: 'idle', message: '업데이트를 확인할 수 있습니다.' }
      : { phase: 'disabled', message: '이 설치에는 업데이트 배포처가 설정되지 않았습니다.' };
    if (!engine) return;
    engine.autoDownload = false;
    engine.autoInstallOnAppQuit = false;
    engine.allowDowngrade = false;
    engine.on('error', () => {
      if (this.installing) void this.recover();
      else this.set({ phase: 'error', message: '업데이트를 완료하지 못했습니다. 다시 확인해 주세요.' });
    });
    engine.on('update-available', (info: { version: string }) => {
      if (this.releaseKey && !trustedRelease(info, this.releaseKey)) {
        this.status({phase:'error', message:'업데이트 서명을 확인할 수 없어 다운로드를 중단했습니다.'});
        return;
      }
      this.status({ phase: 'available', message: '새 버전을 다운로드할 수 있습니다.', version: info.version });
    });
    engine.on('update-not-available', () => this.status({ phase: 'idle', message: '최신 버전입니다.' }));
    engine.on('update-downloaded', (info: { version: string }) => {
      if (this.releaseKey && (this.current.phase !== 'downloading' || this.current.version !== info.version || !trustedRelease(info, this.releaseKey))) {
        this.status({phase:'error', message:'업데이트를 검증하지 못했습니다.'});
        return;
      }
      this.status({ phase: 'ready', message: '새 버전 '+info.version+'을 설치할 수 있습니다. 작업을 저장한 뒤 재시작하세요.', version: info.version });
    });
  }

  get state(): UpdateState { return { ...this.current }; }

  subscribe(listener: (state: UpdateState) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private set(state: UpdateState): void {
    if (this.current.phase === 'disabled') return;
    this.current = state;
    for (const listener of this.listeners) listener(this.state);
  }

  private status(state: UpdateState): void {
    if (!this.installing) this.set(state);
  }

  beginActivity(): () => void {
    if (this.installing || this.current.phase === 'installing') throw new Error('업데이트 적용을 준비하고 있습니다.');
    this.activities++;
    let ended = false;
    return () => { if (!ended) { ended = true; this.activities--; } };
  }

  async check(): Promise<void> {
    if (this.installing) return;
    if (!['idle', 'error', 'available'].includes(this.current.phase)) return;
    this.set({ phase: 'checking', message: '업데이트를 확인하고 있습니다.' });
    try { await this.engine!.checkForUpdates(); }
    catch { this.set({ phase: 'error', message: '업데이트를 확인하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.' }); }
  }

  async download(): Promise<void> {
    if (this.installing) return;
    if (this.current.phase !== 'available') return;
    this.set({ ...this.current, phase: 'downloading', message: '업데이트를 다운로드하고 있습니다.' });
    try { await this.engine!.downloadUpdate(); }
    catch { this.set({ phase: 'error', message: '업데이트를 다운로드하지 못했습니다. 다시 확인해 주세요.' }); }
  }

  async restart(): Promise<RestartResult> {
    if (this.current.phase !== 'ready' || this.activities || this.installing) return 'blocked';
    this.installing = true;
    this.recovery = undefined;
    try {
      await this.prepareRestart();
      if (this.recovery) { await this.recovery; return 'failed'; }
      this.set({ ...this.current, phase: 'installing', message: '업데이트를 적용하고 재시작합니다.' });
      this.engine!.quitAndInstall(true, true);
      // 설치기는 throw 대신 error를 동기 또는 비동기로 보낼 수 있다.
      if (this.recovery) { await this.recovery; return 'failed'; }
      return 'requested';
    } catch {
      await this.recover();
      return 'failed';
    }
  }

  private recover(): Promise<void> {
    this.recovery ??= this.restore();
    return this.recovery;
  }

  private async restore(): Promise<void> {
    this.set({ phase: 'recovering', message: '업데이트에 실패해 작업을 복구하고 있습니다.' });
    try {
      await this.recoverRestart();
      this.installing = false;
      this.set({ phase: 'error', message: '업데이트를 설치하지 못했습니다. 작업은 복구됐습니다. 다시 확인해 주세요.' });
    } catch {
      this.set({ phase: 'recovery-failed', message: '업데이트 설치 후 작업을 복구하지 못했습니다. 앱을 종료한 뒤 다시 실행해 주세요.' });
    }
  }
}

export function createUpdateController(options: { releaseKey?: string; enabled: boolean; prepareRestart: () => Promise<void>; recoverRestart?: () => Promise<void> }): UpdateController {
  if (!options.enabled) return new UpdateController(undefined, false, options.prepareRestart);
  const { autoUpdater } = electronUpdater;
  autoUpdater.logger = null;
  return new UpdateController(autoUpdater as UpdateEngine, options.enabled, options.prepareRestart, options.recoverRestart, options.releaseKey);
}
