import { Worker } from 'node:worker_threads';
import type { ConversationScope, SourceReference } from '../contracts/common.js';
import type { MemoryEvent, MemoryStore, Message } from '../contracts/memory.js';
import type { Command, Response } from './protocol.js';

interface Pending {
  resolve(value: Response['value']): void;
  reject(error: Error): void;
}

/** main 전용 저장소. 경로는 호출자가 앱의 userData 아래에 정한다. */
export class SqliteMemoryStore implements MemoryStore {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private closed = false;
  private closing: Promise<void> | undefined;
  private readonly ready: Promise<void>;

  constructor(private readonly worker: Worker) {
    this.ready = new Promise<void>((resolve, reject) => {
      this.pending.set(0, { resolve: () => resolve(), reject });
    });
    worker.on('message', (response: Response) => {
      const pending = this.pending.get(response.id);
      this.pending.delete(response.id);
      if (response.error) pending?.reject(new Error(response.error));
      else pending?.resolve(response.value);
    });
    worker.on('error', () => this.fail());
    worker.on('exit', () => this.fail());
  }

  private fail(): void {
    this.closed = true;
    for (const pending of this.pending.values()) pending.reject(new Error('저장소 worker가 종료되었습니다. 경로와 DB 버전을 확인하세요.'));
    this.pending.clear();
  }

  private async request(command: Command): Promise<Response['value']> {
    await this.ready;
    if (this.closed) throw new Error('닫힌 저장소입니다.');
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.worker.postMessage({ ...command, id });
      } catch {
        this.pending.delete(id);
        reject(new Error('저장소로 요청을 전달하지 못했습니다.'));
      }
    });
  }

  async appendMessage(message: Message): Promise<void> {
    await this.request({ method: 'appendMessage', value: message });
  }

  async listMessages(scope: ConversationScope, limit: number): Promise<readonly Message[]> {
    return await this.request({ method: 'listMessages', scope, limit }) as readonly Message[];
  }

  async appendEvent(event: MemoryEvent): Promise<void> {
    await this.request({ method: 'appendEvent', value: event });
  }

  async listEvents(scope: ConversationScope): Promise<readonly MemoryEvent[]> {
    return await this.request({ method: 'listEvents', scope }) as readonly MemoryEvent[];
  }

  async getCurrent(scope: ConversationScope): Promise<readonly MemoryEvent[]> {
    return await this.request({ method: 'getCurrent', scope }) as readonly MemoryEvent[];
  }

  async invalidateSource(source: SourceReference): Promise<void> {
    await this.request({ method: 'invalidateSource', value: source });
  }

  close(): Promise<void> {
    this.closing ??= this.request({ method: 'close' }).then(() => { this.closed = true; });
    return this.closing;
  }

  /** 공장 함수에서 준비 완료까지 기다린다. */
  async initialize(): Promise<void> {
    await this.ready;
  }
}

export async function openSqliteMemoryStore(path: string): Promise<SqliteMemoryStore> {
  if (typeof path !== 'string' || !path.length) throw new Error('저장소 파일 경로가 필요합니다.');
  // main의 --input-type, 디버거 등 실행 옵션을 파일 기반 저장소 worker에 상속하지 않는다.
  const store = new SqliteMemoryStore(new Worker(new URL('./worker.js', import.meta.url), { workerData: { path }, execArgv: [] }));
  await store.initialize();
  return store;
}
