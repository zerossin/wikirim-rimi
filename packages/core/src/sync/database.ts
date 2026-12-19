import type { DatabaseSync } from 'node:sqlite';
import type { SourceReference, SourceScope } from '../contracts/common.js';
import type { SourceDocument, SourceEntry } from '../contracts/source.js';
import { MemoryLedger } from '../memory/ledger.js';
import { RetrievalDatabase, type IndexedDocument } from '../retrieval/database.js';
import { sourceKey, sourceScopeKey } from '../storage/keys.js';
import { writeTransaction } from '../storage/migrations.js';
import type { CompleteManifest, SyncState } from './types.js';
import { validateDocument, validateManifest, validateSources } from './validation.js';

/** 동기화 전용 추가 테이블. C4의 user_version과 장부 형식은 바꾸지 않는다. */
export class SyncDatabase {
  private readonly retrieval: RetrievalDatabase;

  constructor(private readonly db: DatabaseSync, private readonly modeIds: readonly string[], initialize = true) {
    if (!modeIds.length || modeIds.some((mode) => typeof mode !== 'string' || !mode.length)) throw new Error('검색에 허용할 모드가 필요합니다.');
    this.retrieval = new RetrievalDatabase(db, initialize);
    if (!initialize) return;
    this.transaction(() => db.exec(`
      CREATE TABLE IF NOT EXISTS sync_states (scope TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_documents (
        scope TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(scope, id)
      );
      CREATE TABLE IF NOT EXISTS sync_excluded (scope TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(scope, id));
    `));
    // 이전 C7 별도 색인은 C5의 공통 색인으로 옮긴 뒤 제거한다.
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sync_fts'").get()) this.transaction(() => {
      for (const row of db.prepare(`SELECT d.payload FROM sync_documents d
        WHERE NOT EXISTS (SELECT 1 FROM sync_excluded e WHERE e.scope = d.scope AND e.id = d.id)`).all()) {
        const document = JSON.parse(String(row.payload)) as SourceDocument;
        if (this.state(document.source.scope).available !== false) this.index(document);
      }
      for (const row of db.prepare('SELECT scope, payload FROM sync_states').all()) {
        const state = JSON.parse(String(row.payload)) as SyncState;
        const [serverId, accountId, rootId, viewId] = JSON.parse(String(row.scope)) as string[];
        this.pruneIndex({ serverId: serverId!, accountId: accountId!, rootId: rootId!, viewId: viewId! }, state.available !== false);
      }
      db.exec('DROP TABLE sync_fts');
    });
  }

  private transaction(action: () => void): void {
    writeTransaction(this.db, action);
  }

  state(scope: SourceScope): SyncState {
    const row = this.db.prepare('SELECT payload FROM sync_states WHERE scope = ?').get(sourceScopeKey(scope));
    return row ? JSON.parse(String(row.payload)) as SyncState : { status: 'idle', processed: 0, total: 0 };
  }

  statePut(scope: SourceScope, state: SyncState): void {
    const previous = this.state(scope);
    this.transaction(() => {
      if (previous.available !== false && state.available === false) this.exclude(scope);
      if (state.status === 'complete' && (previous.available === false
        || JSON.stringify(previous.indexedModeIds) !== JSON.stringify(this.modeIds))) {
        for (const document of this.visibleDocuments(scope)) this.index(document);
      }
      if (state.status === 'complete') this.pruneIndex(scope, state.available !== false);
      const stored = state.status === 'complete' ? { ...state, indexedModeIds: this.modeIds } : state;
      this.db.prepare('INSERT OR REPLACE INTO sync_states VALUES (?, ?)').run(sourceScopeKey(scope), JSON.stringify(stored));
    });
  }

  private exclude(scope: SourceScope): void {
    const ledger = new MemoryLedger(this.db);
    for (const document of this.documents(scope)) ledger.invalidateSource(document.source);
    this.retrieval.removeScope(scope);
  }

  /** C5는 현재 유효한 원본 집합의 파생물이다. 제외·삭제의 과거 경로에 의존하지 않는다. */
  private pruneIndex(scope: SourceScope, available: boolean): void {
    const valid = new Set((available ? this.visibleDocuments(scope) : []).map((doc) => sourceKey(doc.source)));
    const ledger = new MemoryLedger(this.db);
    for (const row of this.db.prepare('SELECT payload FROM retrieval_documents WHERE scope = ?').all(sourceScopeKey(scope))) {
      const source = (JSON.parse(String(row.payload)) as IndexedDocument).document.source;
      if (valid.has(sourceKey(source))) continue;
      this.retrieval.remove(source);
      ledger.invalidateSource(source);
    }
  }

  documents(scope: SourceScope): SourceDocument[] {
    return this.db.prepare('SELECT payload FROM sync_documents WHERE scope = ? ORDER BY id').all(sourceScopeKey(scope))
      .map((row) => JSON.parse(String(row.payload)) as SourceDocument);
  }

  visibleDocuments(scope: SourceScope): SourceDocument[] {
    return this.db.prepare(`SELECT d.payload FROM sync_documents d WHERE d.scope = ?
      AND NOT EXISTS (SELECT 1 FROM sync_excluded e WHERE e.scope = d.scope AND e.id = d.id) ORDER BY d.id`)
      .all(sourceScopeKey(scope)).map((row) => JSON.parse(String(row.payload)) as SourceDocument);
  }

  reconcile(manifest: CompleteManifest): void {
    validateManifest(manifest, manifest.scope);
    this.reconcileEntries(manifest.scope, manifest.entries, true);
  }

  reconcileSources(scope: SourceScope, sources: readonly SourceReference[]): void {
    validateSources(sources, scope);
    this.reconcileEntries(scope, sources.map((source) => ({ source })), false);
  }

  private reconcileEntries(scope: SourceScope, values: readonly Pick<SourceEntry, 'source' | 'linksVersion'>[], compareLinks: boolean): void {
    const entries = new Map(values.map((entry) => [entry.source.documentId, entry]));
    this.transaction(() => {
      for (const old of this.documents(scope)) {
        const entry = entries.get(old.source.documentId);
        if (!entry) this.remove(old);
        else if (sourceKey(entry.source) !== sourceKey(old.source)
          || (compareLinks && entry.linksVersion !== old.linksVersion)) this.excludeDocument(old);
      }
    });
  }

  private remove(document: SourceDocument): void {
    this.excludeDocument(document);
    const args = [sourceScopeKey(document.source.scope), document.source.documentId];
    this.db.prepare('DELETE FROM sync_documents WHERE scope = ? AND id = ?').run(...args);
    this.db.prepare('DELETE FROM sync_excluded WHERE scope = ? AND id = ?').run(...args);
  }

  private excludeDocument(document: SourceDocument): void {
    const args = [sourceScopeKey(document.source.scope), document.source.documentId];
    new MemoryLedger(this.db).invalidateSource(document.source);
    this.db.prepare('INSERT OR IGNORE INTO sync_excluded VALUES (?, ?)').run(...args);
    this.retrieval.remove(document.source);
  }

  put(document: SourceDocument): void {
    validateDocument(document, document);
    this.transaction(() => {
      const scope = sourceScopeKey(document.source.scope);
      this.db.prepare('INSERT OR REPLACE INTO sync_documents VALUES (?, ?, ?)')
        .run(scope, document.source.documentId, JSON.stringify(document));
      this.db.prepare('DELETE FROM sync_excluded WHERE scope = ? AND id = ?').run(scope, document.source.documentId);
      if (this.state(document.source.scope).available !== false) this.index(document);
    });
  }

  private index(document: SourceDocument): void {
    this.retrieval.upsert({ document, modeIds: this.modeIds, syncedAt: new Date().toISOString() });
  }
}
