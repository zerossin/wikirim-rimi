import type { JsonObject, SourceReference, SourceScope } from '../contracts/common.js';
import type { SourceDocument, SourceManifest } from '../contracts/source.js';

export type SyncStatus = 'idle' | 'running' | 'complete' | 'paused' | 'stopped' | 'blocked' | 'failed' | 'retry';
export interface SyncState {
  readonly status: SyncStatus;
  readonly processed: number;
  readonly total: number;
  readonly etag?: string;
  readonly cursor?: string;
  readonly metadata?: JsonObject;
  readonly lastSuccessAt?: number;
  readonly retryAt?: number;
  readonly pending?: boolean;
  readonly nextDocumentAt?: number;
  readonly available?: boolean;
  readonly indexedModeIds?: readonly string[];
}

/** 앱 어댑터는 HTTP 오류를 이 형식으로 변환한다. 원문 응답이나 자격증명을 넣지 않는다. */
export class SyncRequestError extends Error {
  constructor(readonly status: number, readonly retryAt?: number) {
    super('원본 요청에 실패했습니다.');
  }
}

export interface SyncClock {
  now(): number;
  wait(milliseconds: number, signal: AbortSignal): Promise<void>;
}

export type CompleteManifest = Extract<SourceManifest, { status: 'complete' }>;
export type SyncCommand =
  | { method: 'state' | 'documents' | 'cachedDocuments'; scope: SourceScope }
  | { method: 'statePut'; scope: SourceScope; state: SyncState }
  | { method: 'reconcile'; manifest: CompleteManifest }
  | { method: 'reconcileSources'; scope: SourceScope; sources: readonly SourceReference[] }
  | { method: 'put'; document: SourceDocument }
  | { method: 'close' };
export type SyncValue = SyncState | readonly SourceDocument[] | undefined;
