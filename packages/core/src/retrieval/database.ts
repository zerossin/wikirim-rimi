import type { DatabaseSync } from 'node:sqlite';
import type { Evidence, SourceReference, SourceScope } from '../contracts/common.js';
import type { RetrievalQuery } from '../contracts/services.js';
import type { SourceDocument } from '../contracts/source.js';
import { sourceKey, sourceScopeKey } from '../storage/keys.js';
import { writeTransaction } from '../storage/migrations.js';
import { normalizeForSearch as normalize, sourceExcerpt } from './excerpt.js';

export interface IndexedDocument {
  readonly document: SourceDocument;
  readonly modeIds: readonly string[];
  readonly syncedAt: string;
  readonly url?: string;
}

interface Row { id: number; payload: string }
const slot = (source: SourceReference): string => JSON.stringify([sourceScopeKey(source.scope), source.documentId, source.revisionId, source.sourceViewId]);

/** 동기화 원본 한 행과 재생성 가능한 파생 색인을 같은 트랜잭션에서 갱신한다. */
export class RetrievalDatabase {
  constructor(private readonly db: DatabaseSync, initialize = true) {
    if (!initialize) return;
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS retrieval_documents(id INTEGER PRIMARY KEY, slot TEXT UNIQUE NOT NULL, scope TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS retrieval_names(document INTEGER NOT NULL, name TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS retrieval_scope ON retrieval_documents(scope);
      CREATE INDEX IF NOT EXISTS retrieval_name ON retrieval_names(name);
      CREATE VIRTUAL TABLE IF NOT EXISTS retrieval_fts USING fts5(body, tokenize='trigram');
      COMMIT;`);
  }

  upsert(value: IndexedDocument): void {
    const { document: doc } = value;
    sourceKey(doc.source);
    if (!value.modeIds.length || value.modeIds.some((mode) => !mode) || !Number.isFinite(Date.parse(value.syncedAt))) throw new Error('문서 범위와 동기화 시각이 필요합니다.');
    writeTransaction(this.db, () => {
      this.removeSlot(slot(doc.source));
      const id = this.db.prepare('INSERT INTO retrieval_documents(slot,scope,payload) VALUES (?,?,?) RETURNING id').get(slot(doc.source), sourceScopeKey(doc.source.scope), JSON.stringify(value))!.id;
      for (const name of new Set([doc.title, ...doc.aliases].map(normalize))) this.db.prepare('INSERT INTO retrieval_names VALUES (?,?)').run(id!, name);
      this.db.prepare('INSERT INTO retrieval_fts(rowid,body) VALUES (?,?)').run(id!, normalize(doc.body));
    });
  }

  private removeSlot(key: string): void {
    const row = this.db.prepare('SELECT id FROM retrieval_documents WHERE slot=?').get(key);
    if (!row) return;
    this.db.prepare('DELETE FROM retrieval_fts WHERE rowid=?').run(row.id!);
    this.db.prepare('DELETE FROM retrieval_names WHERE document=?').run(row.id!);
    this.db.prepare('DELETE FROM retrieval_documents WHERE id=?').run(row.id!);
  }

  removeScope(scope: SourceScope): void {
    writeTransaction(this.db, () => {
      for (const row of this.db.prepare('SELECT slot FROM retrieval_documents WHERE scope=?').all(sourceScopeKey(scope))) this.removeSlot(row.slot as string);
    });
  }

  remove(source: SourceReference): void {
    writeTransaction(this.db, () => {
      const row = this.db.prepare('SELECT payload FROM retrieval_documents WHERE slot=?').get(slot(source));
      if (row && sourceKey((JSON.parse(row.payload as string) as IndexedDocument).document.source) === sourceKey(source)) this.removeSlot(slot(source));
    });
  }

  private eligible(query: RetrievalQuery): Row[] {
    return (this.db.prepare('SELECT id,payload FROM retrieval_documents WHERE scope=? ORDER BY id').all(sourceScopeKey(query.scope.source)) as unknown as Row[])
      .filter((row) => {
        const value = JSON.parse(row.payload) as IndexedDocument;
        return value.modeIds.includes(query.scope.modeId) && (!query.canonOnly || value.document.isEffectiveCanon);
      });
  }

  private evidence(rows: Row[], query: RetrievalQuery): Evidence[] {
    const offset = query.offset ?? 0;
    for (const value of [offset, query.limit ?? 0]) if (!Number.isSafeInteger(value) || value < 0) throw new Error('쪽 정보는 0 이상의 정수여야 합니다.');
    return rows.slice(offset, query.limit === undefined ? undefined : offset + query.limit).map((row) => {
      const value = JSON.parse(row.payload) as IndexedDocument;
      const doc = value.document;
      return { source: doc.source, title: doc.title, excerpt: sourceExcerpt(doc.body, query.text), syncedAt: value.syncedAt, ...(value.url ? { url: value.url } : {}) };
    });
  }

  search(query: RetrievalQuery, aliasesOnly = false): Evidence[] {
    const rows = this.eligible(query);
    const text = normalize(query.text);
    if (!text) return [];
    const scope = sourceScopeKey(query.scope.source);
    const exact = new Set(this.db.prepare('SELECT document FROM retrieval_names JOIN retrieval_documents ON document=id WHERE scope=? AND name=?').all(scope, text).map((r) => r.document));
    const partial = new Set(this.db.prepare('SELECT document FROM retrieval_names JOIN retrieval_documents ON document=id WHERE scope=? AND instr(name,?)>0').all(scope, text).map((r) => r.document));
    const fts = text.length >= 3 && !aliasesOnly ? this.db.prepare('SELECT retrieval_fts.rowid AS rowid FROM retrieval_fts JOIN retrieval_documents ON retrieval_fts.rowid=id WHERE scope=? AND retrieval_fts MATCH ? ORDER BY rank,retrieval_fts.rowid').all(scope, '"' + text.replaceAll('"', '""') + '"').map((r) => r.rowid) : [];
    const rank = new Map(fts.map((id, index) => [id, index]));
    const scored = rows.map((row) => ({ row, score: exact.has(row.id) ? 0 : partial.has(row.id) ? 1 : rank.has(row.id) ? 2 : !aliasesOnly && text.length < 3 && normalize((JSON.parse(row.payload) as IndexedDocument).document.body).includes(text) ? 3 : 4 }))
      .filter((item) => item.score < 4).sort((a, b) => a.score - b.score || (a.score === 2 ? rank.get(a.row.id)! - rank.get(b.row.id)! : a.row.id - b.row.id));
    return this.evidence(scored.map((item) => item.row), query);
  }

  /** 범위 안의 문서로 이어지는 연결만 돌려준다. 더 멀리 따라갈지는 호출자가 정한다. */
  followLinks(source: SourceReference, query: RetrievalQuery): Evidence[] {
    const bySource = new Map(this.eligible(query).map((row) => [sourceKey((JSON.parse(row.payload) as IndexedDocument).document.source), row]));
    const seed = bySource.get(sourceKey(source));
    if (!seed) return [];
    const targets = new Map<number, Row>();
    for (const link of (JSON.parse(seed.payload) as IndexedDocument).document.outgoingLinks) {
      const target = link.target && bySource.get(sourceKey(link.target));
      if (target && target.id !== seed.id) targets.set(target.id, target);
    }
    return this.evidence([...targets.values()], query);
  }
}
