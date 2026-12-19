import { parentPort, workerData } from 'node:worker_threads';
import { openDatabase } from '../storage/migrations.js';
import { SyncDatabase } from './database.js';
import type { SyncCommand, SyncValue } from './types.js';

const port = parentPort;
if (!port) throw new Error('동기화 저장소는 worker에서 실행해야 합니다.');
const db = openDatabase(workerData.path as string);
let store: SyncDatabase;
try { store =new SyncDatabase(db, workerData.modeIds as readonly string[]); }
catch (error) { db.close(); throw error; }

function execute(command: SyncCommand): SyncValue {
  switch (command.method) {
    case 'state': return store.state(command.scope);
    case 'documents': return store.state(command.scope).available === false ? [] : store.visibleDocuments(command.scope);
    case 'cachedDocuments': return store.visibleDocuments(command.scope);
    case 'statePut': store.statePut(command.scope, command.state); return;
    case 'reconcile': store.reconcile(command.manifest); return;
    case 'reconcileSources': store.reconcileSources(command.scope, command.sources); return;
    case 'put': store.put(command.document); return;
    case 'close': db.close(); return;
  }
}
port.on('message', (command: SyncCommand & { id: number }) => {
  try {
    port.postMessage({ id: command.id, value: execute(command) });
    if (command.method === 'close') port.close();
  } catch { port.postMessage({ id: command.id, error: '동기화 저장소 요청을 처리하지 못했습니다.' }); }
});
port.postMessage({ id: 0 });
