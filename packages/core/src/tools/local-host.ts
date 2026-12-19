import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import type { ProviderTool } from '../contracts/provider.js';
import type { JsonValue, OperationOptions } from '../contracts/common.js';
import { abortable } from './abortable.js';

export interface LocalToolSession {
  list(): Promise<readonly ProviderTool[]>;
  call(name: string, args: JsonValue, options: OperationOptions): Promise<JsonValue>;
}

/** 사용자 비밀 저장소를 외부 클라이언트에 넘기지 않는 프로세스 간 도구 연결. */
export async function openLocalToolHost(options: { readonly connectionFile: string; readonly openSession: () => Promise<LocalToolSession>; readonly callTimeoutMs?: number }) {
  if (!isAbsolute(options.connectionFile)) throw new Error('연결 파일의 절대 경로가 필요합니다.');
  const token = randomBytes(32).toString('hex');
  const sessions = new Map<string, LocalToolSession>();
  const controllers = new Set<AbortController>();
  const server = createServer((request, response) => {
    void handle().catch(() => { if (!response.headersSent) response.writeHead(400); response.end(JSON.stringify({ error: '도구 연결 요청을 처리하지 못했습니다.' })); });
    async function handle() {
      const authorization = Buffer.from(request.headers.authorization ?? ''); const expected = Buffer.from(`Bearer ${token}`);
      if (request.headers.origin || authorization.length !== expected.length || !timingSafeEqual(authorization, expected)) {
        response.writeHead(403); response.end(); return;
      }
      if (request.method !== 'POST' || request.url !== '/companion-tools') { response.writeHead(404); response.end(); return; }
      const chunks: Buffer[] = []; let bytes = 0;
      for await (const chunk of request) { bytes += (chunk as Buffer).length; if (bytes > 4 * 1024 * 1024) throw new Error(); chunks.push(chunk as Buffer); }
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { action?: string; session?: string; name?: string; arguments?: JsonValue };
      let result: unknown;
      if (input.action === 'open') {
        const session = randomUUID(); sessions.set(session, await options.openSession()); result = { session };
      } else if (input.action === 'close') { sessions.delete(input.session ?? ''); result = {}; }
      else {
        const session = sessions.get(input.session ?? ''); if (!session) throw new Error();
        if (input.action === 'list') result = await session.list();
        else if (input.action === 'call' && typeof input.name === 'string') {
          const controller = new AbortController(); controllers.add(controller);
          response.once('close', () => controller.abort());
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(options.callTimeoutMs ?? 60_000)]);
          try { result = await abortable(session.call(input.name, input.arguments ?? {}, { signal }), signal); }
          finally { controllers.delete(controller); }
        } else throw new Error();
      }
      response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(result));
    }
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('로컬 연결 주소를 열지 못했습니다.');
  const descriptor = JSON.stringify({ formatVersion: 1, url: `http://127.0.0.1:${address.port}/companion-tools`, token });
  try { await mkdir(dirname(options.connectionFile), { recursive: true }); await writeFile(options.connectionFile, descriptor, { mode: 0o600 }); }
  catch (error) { server.close(); throw error; }
  return { close: async () => {
    for (const controller of controllers) controller.abort(); sessions.clear();
    server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
    if (await readFile(options.connectionFile, 'utf8').catch(() => '') === descriptor) await rm(options.connectionFile, { force: true });
  } };
}
