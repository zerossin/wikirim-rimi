/** 서버가 반환한 미리보기·근거도 현재 연결의 웹 주소로 제한한다. */
export function serverOrigin(value: string): string {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))) {
    throw new Error('HTTPS 위키림 서버 주소를 입력하세요.');
  }
  return url.origin;
}
export function webLink(server: string, value: string): string {
  const url = new URL(value, server);
  if (url.origin !== serverOrigin(server) || url.username || url.password || !/^\/wiki\/[1-9]\d*(?:\/|$)/.test(url.pathname)) {
    throw new Error('현재 위키림의 문서 주소가 아닙니다.');
  }
  return url.href;
}
