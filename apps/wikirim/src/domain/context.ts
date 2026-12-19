import type { JsonObject, SourceReference } from '@companion/core';
import { object, sameSource } from './projection.js';

/** C7에서 읽은 현재 메타데이터로 출처를 결속한다. 메타데이터에 남은 옛 판을 현재 문서에 붙이지 않는다. */
export function documentProvenance(metadata: JsonObject, source: SourceReference): { readonly citation: string; readonly url: string } {
  const entry = object(object(metadata.documents ?? {})[source.documentId]);
  if (!sameSource(object(entry.source) as unknown as SourceReference, source)
    || typeof entry.citation !== 'string' || typeof entry.url !== 'string') throw new Error('현재 문서의 인용 정보를 확인할 수 없습니다.');
  const url = new URL(entry.url);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('문서 주소가 올바르지 않습니다.');
  return { citation: entry.citation, url: url.href };
}
