import { parentPort, workerData } from 'node:worker_threads';
import { MemoryLedger } from '../memory/ledger.js';
import { openDatabase } from './migrations.js';
import type { Request, Response } from './protocol.js';

const port = parentPort;
if (!port) throw new Error('저장소는 전용 worker에서 실행해야 합니다.');
const database = openDatabase(workerData.path as string);
const ledger = new MemoryLedger(database);

function execute(request: Request): Response['value'] {
  switch (request.method) {
    case 'appendMessage': ledger.appendMessage(request.value); return;
    case 'listMessages': return ledger.listMessages(request.scope, request.limit);
    case 'appendEvent': ledger.appendEvent(request.value); return;
    case 'listEvents': return ledger.listEvents(request.scope);
    case 'getCurrent': return ledger.getCurrent(request.scope);
    case 'invalidateSource': ledger.invalidateSource(request.value); return;
    case 'close': database.close(); return;
  }
}

port.on('message', (request: Request) => {
  try {
    const value = execute(request);
    port.postMessage({ id: request.id, value });
    if (request.method === 'close') port.close();
  } catch {
    // SQLite 오류에는 사용자 입력이 포함될 수 있어 원문을 외부로 보내지 않는다.
    port.postMessage({ id: request.id, error: '저장소 요청을 처리하지 못했습니다. 입력과 대화 범위를 확인하세요.' });
  }
});
port.postMessage({ id: 0 });
