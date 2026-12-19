import { setTimeout } from 'node:timers/promises';
import type { OperationOptions, SourceScope } from '../contracts/common.js';
import type { SourceAdapter, SourceDocument } from '../contracts/source.js';
import { sourceKey, sourceScopeKey } from '../storage/keys.js';
import { SyncStore } from './store.js';
import { SyncRequestError, type SyncClock, type SyncState, type SyncStatus } from './types.js';
import { validateDocument, validateManifest, validateSources } from './validation.js';

export { SyncRequestError } from './types.js';
export type { SyncState, SyncStatus, SyncClock } from './types.js';

const clock: SyncClock = {
  now: () => Date.now(),
  wait: async (ms, signal) => { await setTimeout(ms, undefined, { signal }); },
};

/** main 전용. 연결 범위마다 한 실행만 허용하며 다른 연결의 오류는 전파하지 않는다. */
export class SyncEngine {
  private readonly active = new Map<string, { controller: AbortController; done: Promise<SyncState> }>();
  private closing: Promise<void> | undefined;

  constructor(private readonly store: SyncStore, private readonly time: SyncClock) {}

  async getState(scope: SourceScope): Promise<SyncState> {
    return await this.store.request({ method: 'state', scope }) as SyncState;
  }

  async getDocuments(scope: SourceScope): Promise<readonly SourceDocument[]> {
    return await this.store.request({ method: 'documents', scope }) as readonly SourceDocument[];
  }

  /** 일시 정지·인증 중단은 사용자가 연결을 다시 준비한 뒤 명시적으로 해제한다. */
  async resume(scope: SourceScope): Promise<void> {
    if (this.active.has(sourceScopeKey(scope))) throw new Error('동기화가 실행 중입니다.');
    const state = await this.getState(scope);
    await this.save(scope, { ...state, status: 'idle' });
  }

  pause(scope: SourceScope): void { this.active.get(sourceScopeKey(scope))?.controller.abort('paused'); }
  stop(scope: SourceScope): void { this.active.get(sourceScopeKey(scope))?.controller.abort('stopped'); }

  run(adapter: SourceAdapter, scope: SourceScope, options?: OperationOptions): Promise<SyncState> {
    if (this.closing) return Promise.reject(new Error('닫히는 동기화 엔진입니다.'));
    const key = sourceScopeKey(scope);
    if (this.active.has(key)) return Promise.reject(new Error('이 연결은 이미 동기화 중입니다.'));
    const controller = new AbortController();
    const abort = () => controller.abort('stopped');
    options?.signal?.addEventListener('abort', abort, { once: true });
    if (options?.signal?.aborted) abort();
    const done = this.execute(adapter, scope, controller.signal).finally(() => {
      options?.signal?.removeEventListener('abort', abort);
      this.active.delete(key);
    });
    this.active.set(key, { controller, done });
    return done;
  }

  private async save(scope: SourceScope, state: SyncState): Promise<SyncState> {
    await this.store.request({ method: 'statePut', scope, state });
    return state;
  }

  private async execute(adapter: SourceAdapter, scope: SourceScope, signal: AbortSignal): Promise<SyncState> {
    let state = await this.getState(scope);
    if (['paused', 'stopped', 'blocked'].includes(state.status)) return state;
    if (state.retryAt !== undefined && state.retryAt > this.time.now()) return state;
    try {
      signal.throwIfAborted();
      state = await this.save(scope, { ...state, status: 'running', processed: 0, total: 0 });
      let listingOpen = true;
      let listed = false;
      const manifest = await adapter.getManifest(scope, state.pending ? undefined : state.etag, { signal, onListed: async (sources) => {
        signal.throwIfAborted();
        if (!listingOpen || listed) throw new Error('종료되거나 중복된 목록 통지입니다.');
        validateSources(sources, scope);
        listed = true;
        state = await this.save(scope, { ...state, pending: true });
        signal.throwIfAborted();
        if (!listingOpen) throw new Error('종료된 목록 요청입니다.');
        await this.store.request({ method: 'reconcileSources', scope, sources });
      } }).finally(() => { listingOpen = false; });
      signal.throwIfAborted();
      validateManifest(manifest, scope);
      if (manifest.status === 'not-modified') {
        if (state.pending || !state.etag || manifest.etag !== state.etag || !state.cursor) throw new Error('확정된 목록이 없습니다.');
        const documents = await this.store.request({ method: 'cachedDocuments', scope }) as readonly SourceDocument[];
        state = { ...state, processed: documents.length, total: documents.length };
      } else {
        state = await this.save(scope, { ...state, pending: true });
        await this.store.request({ method: 'reconcile', manifest });
        state = await this.syncDocuments(adapter, scope, manifest.entries, state, signal);
        state = { ...state, pending: false, etag: manifest.etag, cursor: manifest.cursor, metadata: manifest.metadata };
      }
      signal.throwIfAborted();
      return await this.save(scope, { ...state, status: 'complete', available: true, lastSuccessAt: this.time.now(), retryAt: this.time.now() + 900_000 });
    } catch (error) {
      // 부분 진행은 이미 저장되어 있으므로 완료 ETag·커서를 건드리지 않는다.
      state = await this.getState(scope);
      if (error instanceof SyncRequestError && error.status === 429) {
        state = { ...state, retryAt: Math.max(error.retryAt ?? this.time.now() + 900_000, this.time.now()) };
      }
      const status = this.failureStatus(error, signal);
      if (status === 'blocked') state = { ...state, available: false };
      return this.save(scope, { ...state, status });
    }
  }

  private failureStatus(error: unknown, signal: AbortSignal): SyncStatus {
    if (error instanceof SyncRequestError && (error.status === 401 || error.status === 403)) return 'blocked';
    if (signal.aborted) return signal.reason === 'paused' ? 'paused' : 'stopped';
    if (error instanceof SyncRequestError) {
      if (error.status === 429) return 'retry';
    }
    return 'failed';
  }

  private async syncDocuments(adapter: SourceAdapter, scope: SourceScope,
    entries: readonly import('../contracts/source.js').SourceEntry[], state: SyncState, signal: AbortSignal): Promise<SyncState> {
    const documents = await this.store.request({ method: 'cachedDocuments', scope }) as readonly SourceDocument[];
    const cached = new Map(documents.map((document) => [document.source.documentId, document]));
    state = await this.save(scope, { ...state, total: entries.length, processed: 0 });
    for (const entry of entries) {
      signal.throwIfAborted();
      const old = cached.get(entry.source.documentId);
      if (!old || sourceKey(old.source) !== sourceKey(entry.source) || old.linksVersion !== entry.linksVersion || old.title !== entry.title
        || old.isEffectiveCanon !== entry.isEffectiveCanon || JSON.stringify(old.aliases) !== JSON.stringify(entry.aliases)) {
        const delay = (state.nextDocumentAt ?? 0) - this.time.now();
        if (delay > 0) await this.time.wait(delay, signal);
        signal.throwIfAborted();
        state = await this.save(scope, { ...state, nextDocumentAt: this.time.now() + 250 });
        const document = await adapter.getDocument(entry.source, { signal });
        signal.throwIfAborted();
        validateDocument(document, entry);
        await this.store.request({ method: 'put', document });
      }
      state = await this.save(scope, { ...state, processed: state.processed + 1 });
    }
    return state;
  }

  close(): Promise<void> {
    this.closing ??= this.closeStore();
    return this.closing;
  }

  private async closeStore(): Promise<void> {
    const running = [...this.active.values()];
    for (const item of running) item.controller.abort('stopped');
    await Promise.allSettled(running.map((item) => item.done));
    await this.store.request({ method: 'close' });
  }
}

export async function openSqliteSyncEngine(path: string, time: SyncClock = clock, modeIds: readonly string[] = ['normal']): Promise<SyncEngine> {
  if (typeof path !== 'string' || !path.length) throw new Error('저장소 파일 경로가 필요합니다.');
  const store = new SyncStore(path, modeIds);
  await store.initialize();
  return new SyncEngine(store, time);
}
