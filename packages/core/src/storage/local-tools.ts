import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { ConversationScope, SourceReference, SourceScope } from '../contracts/common.js';
import type { RetrievalService } from '../contracts/services.js';
import { MemoryLedger } from '../memory/ledger.js';
import { RetrievalDatabase } from '../retrieval/database.js';
import { SyncDatabase } from '../sync/database.js';
import { schemaVersion } from './migrations.js';

const unavailable = '로컬 DB를 열 수 없습니다. 앱 업데이트가 끝난 뒤 자료를 동기화하고 다시 연결하세요.';
const tables = ['messages', 'memory_events', 'invalid_sources', 'sync_states', 'sync_documents', 'sync_excluded', 'retrieval_documents', 'retrieval_names', 'retrieval_fts'];

function checkUpdating(path: string): void {
  if (existsSync(`${path}.updating`)) throw new Error('앱 업데이트가 진행 중입니다. 업데이트가 끝난 뒤 다시 연결하세요.');
}

function check(database: DatabaseSync): void {
  const version = database.prepare('PRAGMA user_version').get()?.user_version;
  if (typeof version === 'number' && version > schemaVersion) throw new Error('로컬 DB의 스키마가 더 높습니다. 앱을 업데이트한 뒤 다시 연결하세요.');
  const present = new Set(database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
  if (version !== schemaVersion || tables.some((table) => !present.has(table)) || database.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal') throw new Error(unavailable);
}

/** 기존 자료 전용. 스키마 생성·이전과 원격 연결을 하지 않는다. */
export function openLocalToolStore(path: string, modeIds: readonly string[]) {
  checkUpdating(path);
  let identity;
  try { identity = statSync(path); } catch { throw new Error('로컬 DB가 없습니다. 앱에서 자료를 동기화한 뒤 다시 연결하세요.'); }
  const probe = new DatabaseSync(path, { readOnly: true, timeout: 5_000 });
  try { check(probe); } finally { probe.close(); }
  const database = new DatabaseSync(path, { timeout: 5_000 });
  const ledger = new MemoryLedger(database);
  const synced = new SyncDatabase(database, modeIds, false);
  const index = new RetrievalDatabase(database, false);
  let queue: Promise<unknown> = Promise.resolve();
  const retrieval: RetrievalService = {
    search: async (query) => index.search(query), findAliases: async (query) => index.search(query, true),
    followLinks: async (source, query) => index.followLinks(source, query),
  };
  return {
    sync: { getState: async (source: SourceScope) => synced.state(source), getDocuments: async (source: SourceScope) => synced.visibleDocuments(source) },
    retrieval,
    memory: { getCurrent: async (scope: ConversationScope) => ledger.getCurrent(scope) },
    worlds: () => database.prepare('SELECT scope FROM sync_states ORDER BY scope').all().map((row) => {
      const [serverId, accountId, rootId, viewId] = JSON.parse(String(row.scope)) as [string, string, string, string];
      const source = { serverId, accountId, rootId, viewId };
      return { source, state: synced.state(source) };
    }),
    remember: (scope: ConversationScope, text: string, sources: readonly SourceReference[]) => {
      const id = randomUUID(); const createdAt = new Date().toISOString(); const origin = 'external-mcp';
      ledger.appendMessage({ id, scope, role: 'assistant', text, createdAt, evidence: [], origin });
      ledger.appendEvent({ id, scope, text, createdAt, sourceMessageId: id, sources, origin,
        kind: scope.modeId === 'play' ? 'play-assumption' : 'open-setting', status: 'unresolved' });
      return { id, status: 'unresolved', origin };
    },
    snapshot<T>(action: () => Promise<T>, write = false): Promise<T> {
      const result = queue.then(async () => {
        checkUpdating(path);
        let current;
        try { current = statSync(path); } catch { throw new Error(unavailable); }
        if (current.ino !== identity.ino || current.dev !== identity.dev) throw new Error(unavailable);
        try { database.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN'); }
        catch { throw new Error('로컬 DB가 업데이트 중이거나 다른 쓰기를 처리하고 있습니다. 잠시 후 다시 연결하세요.'); }
        try { check(database); const value = await action(); database.exec('COMMIT'); return value; }
        catch (error) { database.exec('ROLLBACK'); throw error; }
      });
      queue = result.catch(() => {});
      return result;
    },
    close: async () => { await queue; database.close(); },
  };
}
