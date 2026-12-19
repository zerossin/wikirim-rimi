import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { SourceReference, SourceScope } from '@companion/core';
import type { LocalConversation } from './contracts.js';
import { record, string } from './contracts.js';

export interface ConnectionRecord { readonly serverUrl: string; readonly accountId: string; readonly clientId: string; readonly redirectUri: string; readonly rootIds: readonly string[] }
/** 공식 대화 하나의 이어 가기 정보. 회수 판단을 위해 그 대화 기록에 남은 문서·판과 전달한 기억을 함께 둔다. */
export interface ThreadRecord {
  readonly id: string;
  readonly config: string;
  readonly reads: SourceReference[];
  readonly listed: string[];
  memories: string[];
  introduced: boolean;
}
export interface PreferencesData {
  connection: ConnectionRecord | null;
  conversations: LocalConversation[];
  source: SourceScope | null;
  modelId: string;
  /** 빈 값은 모델 기본값이다. */
  effort: string;
  maps: Record<string, string[]>;
  threads: Record<string, ThreadRecord>;
}
/** userData의 연결 설정·대화 목록만 저장한다. 본문·메시지·키의 원본은 코어에 둔다. */
export class Preferences {
  readonly data: PreferencesData = { connection: null, conversations: [], source: null, modelId: '', effort: '', maps: {}, threads: {} };
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly path: string) {}
  async load(): Promise<void> {
    let raw: string;
    try { raw = await readFile(this.path, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    const parsed = record(JSON.parse(raw));
    if (parsed.version !== 1) throw new Error('저장된 앱 설정의 버전을 확인해 주세요.');
    const data = record(parsed.data);
    if (!Array.isArray(data.conversations) || !data.maps || typeof data.maps !== 'object') throw new Error('저장된 앱 설정을 읽을 수 없습니다.');
    // 범위는 코어 저장소와 IPC에서도 다시 검사한다. 알 수 없는 필드는 복사하지 않는다.
    this.data.conversations = data.conversations.map((item) => {
      const row = record(item);
      return { title: string(row.title, 120), scope: readScope(row.scope) };
    });
    this.data.modelId = typeof data.modelId === 'string' ? data.modelId : '';
    this.data.effort = typeof data.effort === 'string' ? data.effort : '';
    this.data.threads = Object.fromEntries(Object.entries(record(data.threads ?? {})).map(([key, value]) => [key, readThread(value)]));
    this.data.source = data.source ? readSource(data.source) : null;
    this.data.maps = Object.fromEntries(Object.entries(record(data.maps)).map(([key, ids]) => {
      if (!Array.isArray(ids) || ids.length > 12 || ids.some((id) => typeof id !== 'string')) throw new Error('지도 설정을 읽을 수 없습니다.');
      return [key, ids as string[]];
    }));
    if (data.connection) {
      const conn = record(data.connection);
      this.data.connection = { serverUrl: string(conn.serverUrl, 2048), accountId: string(conn.accountId, 128),
        clientId: string(conn.clientId, 256), redirectUri: string(conn.redirectUri, 2048),
        rootIds: Array.isArray(conn.rootIds) ? conn.rootIds.map((id) => string(id, 128)) : [] };
    }
  }
  save(): Promise<void> {
    const value = JSON.stringify({ version: 1, data: this.data });
    const next = this.queue.then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(`${this.path}.tmp`, value, { mode: 0o600 });
      await rename(`${this.path}.tmp`, this.path);
    });
    this.queue = next.catch(() => {});
    return next;
  }
}
function readSource(value: unknown): SourceScope {
  const source = record(value);
  return { serverId: string(source.serverId, 2048), accountId: string(source.accountId, 128),
    rootId: string(source.rootId, 128), viewId: string(source.viewId, 128) };
}
function strings(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('저장된 앱 설정을 읽을 수 없습니다.');
  return value.map((item) => string(item, 128));
}
function readThread(value: unknown): ThreadRecord {
  const thread = record(value);
  if (!Array.isArray(thread.reads) || typeof thread.introduced !== 'boolean') throw new Error('저장된 앱 설정을 읽을 수 없습니다.');
  return { id: string(thread.id, 128), config: string(thread.config, 128), listed: strings(thread.listed), memories: strings(thread.memories), introduced: thread.introduced,
    reads: thread.reads.map((item) => {
      const source = record(item);
      return { scope: readSource(source.scope), documentId: string(source.documentId, 128), revisionId: string(source.revisionId, 128),
        sourceViewId: string(source.sourceViewId, 128), version: string(source.version) };
    }) };
}
function readScope(value: unknown) {
  const scope = record(value);
  return { source: readSource(scope.source), conversationId: string(scope.conversationId, 128),
    branchId: string(scope.branchId, 128), modeId: string(scope.modeId, 128) };
}
