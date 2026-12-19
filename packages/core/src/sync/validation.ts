import type { SourceReference, SourceScope } from '../contracts/common.js';
import type { SourceDocument, SourceEntry, SourceManifest } from '../contracts/source.js';
import { sourceKey, sourceScopeKey } from '../storage/keys.js';

function validateEntry(entry: SourceEntry, scope: SourceScope): void {
  sourceKey(entry.source);
  if (sourceScopeKey(entry.source.scope) !== sourceScopeKey(scope)
    || typeof entry.title !== 'string' || !Array.isArray(entry.aliases)
    || !entry.aliases.every((alias) => typeof alias === 'string')
    || typeof entry.isEffectiveCanon !== 'boolean'
    || (entry.linksVersion !== undefined && (typeof entry.linksVersion !== 'string' || !entry.linksVersion.length))) throw new Error('잘못된 문서 목록입니다.');
}

export function validateSources(sources: readonly SourceReference[], scope: SourceScope): void {
  if (!Array.isArray(sources) || sources.length > 10_000) throw new Error('완전한 출처 목록이 필요합니다.');
  const ids = new Set<string>();
  const views = new Set<string>();
  for (const source of sources) {
    sourceKey(source);
    if (sourceScopeKey(source.scope) !== sourceScopeKey(scope) || ids.has(source.documentId)) throw new Error('잘못된 출처 목록입니다.');
    ids.add(source.documentId);
    views.add(source.sourceViewId);
  }
  if (views.size > 100) throw new Error('조회 위키 수를 초과했습니다.');
}

export function validateManifest(manifest: SourceManifest, scope: SourceScope): void {
  if (typeof manifest.etag !== 'string' || !manifest.etag.length) throw new Error('ETag가 필요합니다.');
  if (manifest.status === 'not-modified') return;
  if (manifest.status !== 'complete' || sourceScopeKey(manifest.scope) !== sourceScopeKey(scope)
    || typeof manifest.cursor !== 'string' || !manifest.cursor.length
    || !manifest.metadata || typeof manifest.metadata !== 'object' || Array.isArray(manifest.metadata)
    || !Array.isArray(manifest.entries) || manifest.entries.length > 10_000) throw new Error('완전한 목록이 필요합니다.');
  const ids = new Set<string>();
  const views = new Set<string>();
  JSON.stringify(manifest.metadata, (_key, value: unknown) => {
    if (value === null || ['string', 'boolean', 'object'].includes(typeof value)) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    throw new Error('직렬화할 수 없는 메타데이터입니다.');
  });
  for (const entry of manifest.entries) {
    validateEntry(entry, scope);
    if (ids.has(entry.source.documentId)) throw new Error('문서가 중복된 목록입니다.');
    ids.add(entry.source.documentId);
    views.add(entry.source.sourceViewId);
  }
  if (views.size > 100) throw new Error('조회 위키 수를 초과했습니다.');
}

export function validateDocument(document: SourceDocument, entry: SourceEntry): void {
  validateEntry(document, entry.source.scope);
  if (sourceKey(document.source) !== sourceKey(entry.source)
    || document.title !== entry.title || document.isEffectiveCanon !== entry.isEffectiveCanon
    || document.linksVersion !== entry.linksVersion
    || JSON.stringify(document.aliases) !== JSON.stringify(entry.aliases)
    || typeof document.body !== 'string' || typeof document.syntaxVersion !== 'string'
    || !document.syntaxVersion.length || !Array.isArray(document.outgoingLinks)) throw new Error('목록과 본문이 일치하지 않습니다.');
  for (const link of document.outgoingLinks) {
    if (typeof link.label !== 'string') throw new Error('잘못된 문서 연결입니다.');
    if (link.target !== null) sourceKey(link.target);
  }
}
