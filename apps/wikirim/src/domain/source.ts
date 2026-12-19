import { setTimeout } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import type { JsonObject, JsonValue, OperationOptions, SourceAdapter, SourceDocument, SourceManifest, SourceManifestOptions, SourceReference, SourceScope } from '@companion/core';
import { WikirimHttp } from './http.js';
import { id, object, projectDocument, reference, sameScope, sameSource, text } from './projection.js';
import type { Projection } from './projection.js';

export interface WikirimSourceOptions {
  readonly serverUrl: string;
  /** 로그인과 루트 선택을 마친 main 문맥. 계정 ID는 모델 입력에서 받지 않는다. */
  readonly scope: SourceScope;
  readonly syncToken: () => Promise<string>;
  readonly fetch?: typeof fetch;
  /** C7의 getDocuments와 getState.metadata에서 읽는다. 별도 원본 저장소를 만들지 않는다. */
  readonly readStored?: () => Promise<{ readonly documents: readonly SourceDocument[]; readonly metadata: JsonObject }>;
  readonly now?: () => number;
  readonly wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** 선택한 조회 위키 하나의 공개 v1 자료 대응. 인스턴스는 연결 수명에 한정한다. */
export class WikirimSourceAdapter implements SourceAdapter {
  readonly id = 'wikirim';
  private readonly scope: SourceScope;
  private readonly http: WikirimHttp;
  private projections = new Map<string, Projection>();
  private prepared = new Map<string, Projection>();
  private nextRequestAt = 0;

  constructor(private readonly options: WikirimSourceOptions) {
    this.scope = Object.freeze({ ...options.scope });
    for (const value of [this.scope.rootId, this.scope.viewId]) {
      if (id(Number(value)) !== value) throw new Error('위키 식별자가 올바르지 않습니다.');
    }
    if (!this.scope.serverId || !this.scope.accountId) throw new Error('서버와 계정 문맥이 필요합니다.');
    this.http = new WikirimHttp(options.serverUrl, options.syncToken, options.fetch, options.now);
  }

  async listScopes(options?: OperationOptions): Promise<readonly SourceScope[]> {
    options?.signal?.throwIfAborted();
    return [{ ...this.scope }];
  }

  private assertScope(scope: SourceScope): void {
    if (!sameScope(scope, this.scope)) throw new Error('현재 연결의 조회 범위가 아닙니다.');
  }

  private async load(raw: JsonObject, source: SourceReference, entries: ReadonlyMap<string, SourceReference>, options?: OperationOptions): Promise<Projection> {
    const now = this.options.now ?? Date.now;
    const delay = this.nextRequestAt - now();
    if (delay > 0) await (this.options.wait ?? (async (ms, signal) => { await setTimeout(ms, undefined, { signal }); }))(delay, options?.signal);
    options?.signal?.throwIfAborted();
    try {
      const response = await this.http.get(`/api/sync/v1/wikis/${source.scope.viewId}/documents/${source.documentId}`, options);
      if (response.status === 304) throw new Error('본문이 없는 문서 응답입니다.');
      const projection = projectDocument(object(await response.json()), source, entries);
      if (projection.document.title !== text(raw.title)) throw new Error('목록과 문서 제목이 다릅니다.');
      return projection;
    } finally { this.nextRequestAt = now() + 250; }
  }

  async getManifest(scope: SourceScope, etag?: string, options?: SourceManifestOptions): Promise<SourceManifest> {
    this.assertScope(scope);
    const response = await this.http.get('/api/sync/v1/manifest', options, etag);
    const nextEtag = text(response.headers.get('ETag'));
    if (response.status === 304) {
      if (!etag || etag !== nextEtag) throw new Error('확정된 목록과 ETag가 다릅니다.');
      return { status: 'not-modified', etag: nextEtag };
    }
    const raw = object(await response.json());
    const rows = validateListing(raw, this.scope);
    const refs = new Map(rows.map((row) => { const ref = reference(row, this.scope); return [ref.documentId, ref]; }));
    if (refs.size !== rows.length) throw new Error('문서가 중복된 목록입니다.');
    options?.signal?.throwIfAborted();
    await options?.onListed?.([...refs.values()]);
    const stored = await this.options.readStored?.();
    const oldDocuments = new Map((stored?.documents ?? [...this.projections.values()].map((item) => item.document)).map((doc) => [doc.source.documentId, doc]));
    const oldProvenance = stored?.metadata.documents ? object(stored.metadata.documents)
      : Object.fromEntries([...this.projections].map(([key, value]) => [key, value.provenance]));
    const next = new Map<string, Projection>();
    for (const row of rows) {
      options?.signal?.throwIfAborted();
      const source = refs.get(id(row.documentId))!;
      const old = oldDocuments.get(source.documentId);
      const provenance = oldProvenance[source.documentId];
      // 연결 투영도 대상 집합에 의존한다. 서버 버전이 같을 때만 이전 것을 재사용한다.
      const cached = this.prepared.get(source.documentId);
      const storedProjection = old && sameSource(old.source, source) && old.title === row.title && provenance
        ? { document: old, provenance: object(provenance) } : undefined;
      const prepared = cached && sameSource(cached.document.source, source) && cached.document.title === row.title ? cached : undefined;
      const projection = refreshLinks(prepared ?? storedProjection ?? await this.load(row, source, refs, options), refs);
      this.prepared.set(source.documentId, projection);
      next.set(source.documentId, projection);
    }
    options?.signal?.throwIfAborted();
    this.projections = next;
    this.prepared = new Map(next);
    return { status: 'complete', scope: { ...this.scope }, etag: nextEtag, cursor: text(raw.cursor),
      entries: [...next.values()].map(({ document: { body: _body, syntaxVersion: _syntax, outgoingLinks: _links, ...entry } }) => entry),
      metadata: { wikis: raw.wikis!, templateManifests: raw.templateManifests!, instructions: raw.instructions!,
        scopeUnavailable: raw.scopeUnavailable === true,
        documents: Object.fromEntries([...next].map(([key, value]) => [key, value.provenance])) } };
  }

  async getDocument(source: SourceReference, options?: OperationOptions): Promise<SourceDocument> {
    this.assertScope(source.scope);
    options?.signal?.throwIfAborted();
    const value = this.projections.get(source.documentId)?.document;
    if (!value || !sameSource(value.source, source)) throw new Error('현재 완전한 목록에 없는 문서입니다.');
    return structuredClone(value);
  }
}

function validateListing(raw: JsonObject, scope: SourceScope): JsonObject[] {
  if (raw.apiVersion !== 'v1' || id(raw.rootWikiId) !== scope.rootId
    || !Array.isArray(raw.wikis) || raw.wikis.length > 100 || !Array.isArray(raw.entries) || raw.entries.length > 10_000
    || !Array.isArray(raw.templateManifests) || typeof raw.instructions !== 'string' || !text(raw.cursor)) {
    throw new Error('완전한 위키림 목록이 필요합니다.');
  }
  if (raw.scopeUnavailable === true) {
    if (raw.wikis.length || raw.entries.length) throw new Error('범위 제외 응답이 올바르지 않습니다.');
    return [];
  }
  const views = new Set(raw.wikis.map((wiki: JsonValue) => id(object(wiki).id)));
  if (views.size !== raw.wikis.length || !views.has(scope.rootId)) throw new Error('루트 위키가 목록에 없거나 중복입니다.');
  const rows = raw.entries.map(object);
  const keys = new Set<string>();
  for (const row of rows) {
    if (!views.has(id(row.wikiId))) throw new Error('목록 범위 밖의 문서입니다.');
    const source = reference(row, { ...scope, viewId: id(row.wikiId) });
    text(row.title);
    const key = `${row.wikiId}/${source.documentId}`;
    if (keys.has(key)) throw new Error('문서가 중복된 목록입니다.');
    keys.add(key);
  }
  return rows.filter((row) => id(row.wikiId) === scope.viewId);
}

/** 본문은 그대로 재사용해도 연결의 대상 판·버전은 현재 완전 목록에 맞춘다. */
function refreshLinks(projection: Projection, refs: ReadonlyMap<string, SourceReference>): Projection {
  const outgoingLinks = projection.document.outgoingLinks.map((link) => ({ ...link,
    target: link.target ? refs.get(link.target.documentId) ?? null : null }));
  const linksVersion = createHash('sha256').update(JSON.stringify(outgoingLinks)).digest('hex');
  return { ...projection, document: { ...projection.document, outgoingLinks, linksVersion } };
}
