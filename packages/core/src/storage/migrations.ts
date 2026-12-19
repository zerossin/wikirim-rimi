import { DatabaseSync } from 'node:sqlite';

// 기억·검색·동기화 worker가 같은 파일에 따로 연결하므로, 다른 연결이 쓰는 동안 즉시 실패하지 않고 기다린다.
const busyTimeoutMs = 5_000;
export const schemaVersion = 1;

/** 공용 장부 파일의 연결을 열고 이전한다. 실패하면 연결을 닫는다. */
export function openDatabase(path: string): DatabaseSync {
  const database = new DatabaseSync(path, { timeout: busyTimeoutMs });
  // 읽기 연결이 다른 연결의 COMMIT을 막아 교착하지 않도록 쓰기 기록(WAL)을 쓴다.
  try { database.exec('PRAGMA journal_mode = WAL'); migrate(database); return database; }
  catch (error) { database.close(); throw error; }
}

/** 쓰기 잠금을 먼저 잡아 읽은 뒤 쓰기로 올리다 실패하지 않는다. 바깥 트랜잭션 안에서는 저장점으로 묶는다. */
export function writeTransaction(database: DatabaseSync, action: () => void): void {
  const nested = database.isTransaction;
  database.exec(nested ? 'SAVEPOINT write_transaction' : 'BEGIN IMMEDIATE');
  try { action(); database.exec(nested ? 'RELEASE write_transaction' : 'COMMIT'); }
  catch (error) { database.exec(nested ? 'ROLLBACK TO write_transaction; RELEASE write_transaction' : 'ROLLBACK'); throw error; }
}

/** 실패와 미래 버전 거부 시 기존 장부를 그대로 보존한다. */
function migrate(database: DatabaseSync): void {
  writeTransaction(database, () => {
    const version = database.prepare('PRAGMA user_version').get()?.user_version;
    if (typeof version !== 'number' || version > schemaVersion) throw new Error('지원하지 않는 저장소 버전입니다.');
    if (version === 0) database.exec(`
      CREATE TABLE messages (
        sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL, id TEXT NOT NULL,
        payload TEXT NOT NULL, UNIQUE(scope, id)
      );
      CREATE TABLE memory_events (
        sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL, id TEXT NOT NULL,
        replaces_id TEXT, payload TEXT NOT NULL,
        UNIQUE(scope, id), UNIQUE(scope, replaces_id)
      );
      CREATE TABLE invalid_sources (source TEXT PRIMARY KEY);
      PRAGMA user_version = 1;
    `);
  });
}
