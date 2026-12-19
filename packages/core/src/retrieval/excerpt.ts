const fold = (text: string): string => text.normalize('NFKC').toLowerCase();
export const normalizeForSearch = (text: string): string => fold(text).trim();

/** 정규화한 접두사 길이가 offset 이하인 마지막 원문 경계. 합성으로 같은 길이가 되는 경계도 포함한다. */
function originalBoundary(body: string, offset: number): number {
  let low = 0;
  let high = body.length + 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (fold(body.slice(0, middle)).length <= offset) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

/** 색인 좌표를 원문 좌표로 환산한다. 원문을 정규화하거나 검색 구절을 중간에서 자르지 않는다. */
export function sourceExcerpt(body: string, query: string): string {
  const canonical = body.normalize('NFKC');
  const folded = canonical.toLowerCase();
  const needle = normalizeForSearch(query);
  const position = folded.indexOf(needle);
  if (position < 0 || !needle) return body.slice(0, 800);
  let start = position;
  let end = position + needle.length;
  if (canonical !== body || folded.length !== body.length) {
    start = originalBoundary(body, start);
    const boundary = originalBoundary(body, end);
    // 호환문자 하나가 여러 글자로 확장되면 검색 구절 끝을 포함하는 원문 글자까지 보존한다.
    end = fold(body.slice(0, boundary)).length < end ? boundary + 1 : boundary;
  }
  return body.slice(Math.max(0, start - 80), Math.max(start + 800, end));
}
