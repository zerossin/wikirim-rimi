import { parentPort, workerData } from 'node:worker_threads';
import { openDatabase } from '../storage/migrations.js';
import { RetrievalDatabase } from './database.js';
import type { Command, Response } from './protocol.js';

const port = parentPort;
if (!port) throw new Error('검색은 전용 worker에서 실행해야 합니다.');
const db = openDatabase(workerData.path as string);
let retrieval: RetrievalDatabase;
try { retrieval = new RetrievalDatabase(db); }
catch (error) { db.close(); throw error; }

function execute(command: Command): Response['value'] {
  switch (command.method) {
    case 'upsert': retrieval.upsert(command.value); return;
    case 'remove': retrieval.remove(command.source); return;
    case 'removeScope': retrieval.removeScope(command.scope); return;
    case 'search': return retrieval.search(command.query);
    case 'findAliases': return retrieval.search(command.query, true);
    case 'followLinks': return retrieval.followLinks(command.source, command.query);
    case 'close': db.close(); return;
  }
}
port.on('message', (command: Command & { id: number }) => {
  try {
    port.postMessage({ id: command.id, value: execute(command) });
    if (command.method === 'close') port.close();
  } catch { port.postMessage({ id: command.id, error: '검색 요청을 처리하지 못했습니다. 범위와 쪽 정보를 확인하세요.' }); }
});
port.postMessage({ id: 0 });
