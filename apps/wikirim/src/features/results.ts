import { randomUUID } from 'node:crypto';
import type { JsonValue } from '@companion/core';

/** 도구 결과 한 쪽의 글자 수. 런타임이 도구 출력을 줄이기 시작하는 크기보다 작게 둔다. */
export const pageSize = 8000;
// 런타임은 도구 출력이 약 1만 토큰을 넘으면 가운데를 잘라 낸다(실측). 그 전에 나눠 모델이 끝까지 읽게 한다.
const pagedBytes = 32 * 1024;
const keptResults = 8;

export function pageText(text: string, offset: number, limit = pageSize) {
  const low = (index: number) => { const code = text.charCodeAt(index); return code >= 0xdc00 && code <= 0xdfff; };
  const start = Math.min(offset, text.length);
  const begin = start > 0 && low(start) ? start - 1 : start;
  let end = Math.min(begin + Math.min(limit, pageSize), text.length);
  // 쪽 경계가 서로게이트 쌍을 나누지 않게 한다.
  if (end < text.length && low(end)) end = end - 1 > begin ? end - 1 : end + 1;
  return { content: text.slice(begin, end), offset: begin, nextOffset: end < text.length ? end : null, totalLength: text.length };
}

/** 큰 도구 결과를 응답 하나의 수명 동안 보관한다. 거절하지 않고 쪽으로 내준다. */
export class ToolResults {
  private readonly kept = new Map<string, string>();

  page(value: JsonValue): JsonValue {
    const text = JSON.stringify(value);
    if (Buffer.byteLength(text) <= pagedBytes) return value;
    const id = randomUUID();
    this.kept.set(id, text);
    // 메모리를 지키는 상한이다. 축출된 결과는 원래 도구를 다시 부르면 된다.
    for (const old of this.kept.keys()) { if (this.kept.size <= keptResults) break; this.kept.delete(old); }
    return this.read(id, 0);
  }

  read(id: string, offset: number, limit?: number): JsonValue {
    const text = this.kept.get(id);
    if (text === undefined) return { error: '결과 보관 기간이 지났습니다. 원래 도구를 다시 호출하세요.' };
    return { resultId: id, ...pageText(text, offset, limit) };
  }

  clear(): void { this.kept.clear(); }
}
