import type { JsonObject, OperationOptions, SourceReference, SourceScope } from './common.js';

export interface SourceEntry {
  readonly source: SourceReference;
  readonly title: string;
  readonly aliases: readonly string[];
  readonly isEffectiveCanon: boolean;
  /** 원본 버전과 별개로 갱신되는 연결 투영 식별자. */
  readonly linksVersion?: string;
}

export interface SourceLink {
  readonly label: string;
  readonly target: SourceReference | null;
}

export interface SourceDocument extends SourceEntry {
  readonly body: string;
  readonly syntaxVersion: string;
  readonly outgoingLinks: readonly SourceLink[];
}

export type SourceManifest =
  | { readonly status: 'not-modified'; readonly etag: string }
  | {
      readonly status: 'complete';
      readonly scope: SourceScope;
      readonly etag: string;
      readonly cursor: string;
      readonly entries: readonly SourceEntry[];
      /** 문서 외 동기화 메타데이터도 문서 차분과 별도로 보존한다. */
      readonly metadata: JsonObject;
    };

export interface SourceManifestOptions extends OperationOptions {
  /** 완전한 목록을 검증한 뒤, 본문 보완 전에 호출하고 회수 완료를 기다린다. */
  readonly onListed?: (sources: readonly SourceReference[]) => Promise<void>;
}

export interface SourceAdapter {
  readonly id: string;
  listScopes(options?: OperationOptions): Promise<readonly SourceScope[]>;
  getManifest(scope: SourceScope, etag?: string, options?: SourceManifestOptions): Promise<SourceManifest>;
  getDocument(source: SourceReference, options?: OperationOptions): Promise<SourceDocument>;
}
