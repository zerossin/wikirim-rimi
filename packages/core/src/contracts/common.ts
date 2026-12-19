/** IPC와 도구 입력에서 사용할 수 있는 직렬화 가능한 값. */
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type JsonObject = { readonly [key: string]: JsonValue };
export type Unsubscribe = () => void;

/** 서버·계정·세계관·조회 문맥을 생략해서 서로 다른 자료를 합치지 않는다. */
export interface SourceScope {
  readonly serverId: string;
  readonly accountId: string;
  readonly rootId: string;
  readonly viewId: string;
}

export interface ConversationScope {
  readonly source: SourceScope;
  readonly conversationId: string;
  readonly modeId: string;
  readonly branchId: string;
}

export interface SourceReference {
  readonly scope: SourceScope;
  readonly documentId: string;
  readonly revisionId: string;
  readonly sourceViewId: string;
  /** 동기화 원본이 반환하는 불투명한 변경 식별자. */
  readonly version: string;
}

export interface Evidence {
  readonly source: SourceReference;
  readonly title: string;
  readonly excerpt: string;
  readonly syncedAt: string;
  readonly url?: string;
}

export interface OperationOptions {
  readonly signal?: AbortSignal;
}
