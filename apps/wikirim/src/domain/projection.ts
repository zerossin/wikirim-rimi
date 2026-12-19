import type { JsonObject, JsonValue, SourceDocument, SourceReference, SourceScope } from '@companion/core';

export function object(value: unknown): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('위키림 응답 형식이 올바르지 않습니다.');
  return value as JsonObject;
}

export function text(value: unknown): string {
  if (typeof value !== 'string' || !value.length) throw new Error('위키림 응답에 필요한 문자열이 없습니다.');
  return value;
}

export function id(value: unknown): string {
  if (!Number.isSafeInteger(value) || Number(value) <= 0) throw new Error('위키림 식별자가 올바르지 않습니다.');
  return String(value);
}

export function sameScope(a: SourceScope, b: SourceScope): boolean {
  return a.serverId === b.serverId && a.accountId === b.accountId && a.rootId === b.rootId && a.viewId === b.viewId;
}

export function sameSource(a: SourceReference, b: SourceReference): boolean {
  return sameScope(a.scope, b.scope) && a.documentId === b.documentId && a.revisionId === b.revisionId
    && a.sourceViewId === b.sourceViewId && a.version === b.version;
}

export function reference(value: JsonObject, scope: SourceScope): SourceReference {
  if (id(value.wikiId) !== scope.viewId) throw new Error('다른 조회 위키의 문서입니다.');
  return { scope, documentId: id(value.documentId), revisionId: id(value.revisionId),
    sourceViewId: id(value.sourceWikiId), version: text(value.version) };
}

export interface Projection {
  readonly document: SourceDocument;
  readonly provenance: JsonObject;
}

/** 위키 문법은 해석하지 않는다. 서버가 선택한 판과 해석한 연결만 대응한다. */
export function projectDocument(raw: JsonObject, source: SourceReference, entries: ReadonlyMap<string, SourceReference>): Projection {
  if (id(raw.id) !== source.documentId || id(object(raw.revision).id) !== source.revisionId
    || id(object(raw.requestedWiki).id) !== source.scope.viewId || id(object(raw.sourceWiki).id) !== source.sourceViewId) {
    throw new Error('목록과 문서의 조회 위키 또는 판이 다릅니다.');
  }
  if (!Array.isArray(raw.aliases) || !raw.aliases.every((alias) => typeof alias === 'string')
    || typeof raw.content !== 'string' || ![1, 2, 3].includes(Number(raw.syntaxVersion))
    || typeof raw.syntaxVersion !== 'number' || !Array.isArray(raw.outgoingLinks)
    || typeof object(raw.canon).adopted !== 'boolean' || !Array.isArray(raw.categories)) {
    throw new Error('문서 메타데이터가 올바르지 않습니다.');
  }
  const outgoingLinks = raw.outgoingLinks.map((item) => {
    const link = object(item);
    if (!['RESOLVED', 'UNRESOLVED', 'UNAVAILABLE'].includes(text(link.status))) throw new Error('연결 상태가 올바르지 않습니다.');
    return { label: text(link.title), target: link.status === 'RESOLVED' ? entries.get(id(link.documentId)) ?? null : null };
  });
  const document: SourceDocument = { source, title: text(raw.title), aliases: raw.aliases as string[],
    isEffectiveCanon: object(raw.canon).adopted as boolean, body: raw.content,
    syntaxVersion: String(raw.syntaxVersion), outgoingLinks };
  const provenance: JsonObject = { source: source as unknown as JsonValue, citation: text(raw.citation), url: text(raw.url),
    categories: raw.categories, canon: raw.canon!, sourceWiki: raw.sourceWiki!, requestedWiki: raw.requestedWiki! };
  return { document, provenance };
}
