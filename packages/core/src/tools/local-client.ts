import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { ProviderTool } from '../contracts/provider.js';
import { runLocalMcpServer } from './stdio.js';
import type { JsonValue } from '../contracts/common.js';

/** 패키지 CLI와 데스크톱 앱을 잇는다. stdout에는 MCP 메시지만 쓴다. */
export async function runLocalMcpClient(connectionFile: string): Promise<void> {
  if (!isAbsolute(connectionFile)) throw new Error('연결 파일의 절대 경로가 필요합니다.');
  const descriptor = JSON.parse(await readFile(connectionFile, 'utf8')) as { formatVersion: number; url: string; token: string };
  const url = new URL(descriptor.url);
  if (descriptor.formatVersion !== 1 || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password ||
      url.pathname !== '/companion-tools' || url.search || url.hash || !/^[0-9a-f]{64}$/.test(descriptor.token)) throw new Error('연결 파일을 확인하세요.');
  const request = async (body: object, signal?: AbortSignal) => {
    const response = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${descriptor.token}`, 'Content-Type': 'application/json' },
      redirect: 'error', body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(65_000)]) : AbortSignal.timeout(65_000) });
    if (!response.ok) throw new Error('Companion에서 자료와 대화를 선택하고 MCP를 다시 연결하세요.');
    return response.json() as Promise<unknown>;
  };
  const opened = await request({ action: 'open' }) as { session: string };
  await runLocalMcpServer({
    list: async () => await request({ action: 'list', session: opened.session }) as ProviderTool[],
    call: async (name, args, options) => await request({ action: 'call', session: opened.session, name, arguments: args }, options.signal) as JsonValue,
  }, async () => { await request({ action: 'close', session: opened.session }).catch(() => {}); });
}
