import type { ConversationScope, Evidence, OperationOptions, SourceReference, Unsubscribe } from './common.js';

export interface RetrievalQuery {
  readonly scope: ConversationScope;
  readonly text: string;
  readonly canonOnly: boolean;
  /** 순위 또는 연결 순서의 쪽 위치. 얼마나 읽을지는 호출자가 정한다. */
  readonly offset?: number;
  readonly limit?: number;
}

export interface RetrievalService {
  search(query: RetrievalQuery, options?: OperationOptions): Promise<readonly Evidence[]>;
  findAliases(query: RetrievalQuery, options?: OperationOptions): Promise<readonly Evidence[]>;
  /** source에서 바로 이어지는 문서만 돌려준다. */
  followLinks(source: SourceReference, query: RetrievalQuery, options?: OperationOptions): Promise<readonly Evidence[]>;
}

export interface UpdateFeed {
  readonly appId: string;
  readonly repository: string;
  readonly channel: string;
}

export type UpdateState =
  | { readonly status: 'idle' | 'checking' | 'up-to-date' }
  | { readonly status: 'available'; readonly version: string }
  | { readonly status: 'downloading'; readonly version: string; readonly percent: number }
  | { readonly status: 'ready'; readonly version: string }
  | { readonly status: 'error'; readonly code: string; readonly message: string };

export interface UpdateService {
  readonly feed: UpdateFeed;
  getState(): UpdateState;
  subscribe(listener: (state: UpdateState) => void): Unsubscribe;
  check(options?: OperationOptions): Promise<void>;
  download(options?: OperationOptions): Promise<void>;
  /** 진행 중인 대화·동기화·적용을 안전하게 멈출 때까지 재시작하지 않는다. */
  restartWhenSafe(): Promise<void>;
}
