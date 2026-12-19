import { Worker } from 'node:worker_threads';
import type { Evidence, OperationOptions, SourceReference, SourceScope } from '../contracts/common.js';
import type { RetrievalQuery, RetrievalService } from '../contracts/services.js';
import type { IndexedDocument } from './database.js';
import type { Command, Response } from './protocol.js';

export type { IndexedDocument } from './database.js';

/** main 전용. C7은 검증한 문서만 upsert하고 회수된 범위는 removeScope한다. */
export class SqliteRetrievalService implements RetrievalService {
  private nextId = 1;
  private closed = false;
  private closing: Promise<void> | undefined;
  private readonly pending = new Map<number, { resolve(value: Response['value']): void; reject(error: Error): void }>();
  readonly ready: Promise<void>;

  constructor(private readonly worker: Worker) {
    this.ready = new Promise((resolve, reject) => this.pending.set(0, { resolve: () => resolve(), reject }));
    worker.on('message', (response: Response) => {
      const pending = this.pending.get(response.id);
      this.pending.delete(response.id);
      if (response.error) pending?.reject(new Error(response.error));
      else pending?.resolve(response.value);
    });
    const fail = (): void => {
      this.closed = true;
      for (const pending of this.pending.values()) pending.reject(new Error('검색 worker가 종료되었습니다.'));
      this.pending.clear();
    };
    worker.on('error', fail);
    worker.on('exit', fail);
  }

  private async request(command: Command, options?: OperationOptions): Promise<Response['value']> {
    await this.ready;
    options?.signal?.throwIfAborted();
    if (this.closed) throw new Error('닫힌 검색 저장소입니다.');
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const abort = (): void => { this.pending.delete(id); reject(new Error('검색이 중단되었습니다.')); };
      const cleanup = (): void => options?.signal?.removeEventListener('abort', abort);
      this.pending.set(id, { resolve: (value) => { cleanup(); resolve(value); }, reject: (error) => { cleanup(); reject(error); } });
      options?.signal?.addEventListener('abort', abort, { once: true });
      try { this.worker.postMessage({ ...command, id }); }
      catch { this.pending.delete(id); cleanup(); reject(new Error('검색 요청을 전달하지 못했습니다.')); }
    });
  }

  async upsert(value: IndexedDocument): Promise<void> { await this.request({ method: 'upsert', value }); }
  async remove(source: SourceReference): Promise<void> { await this.request({ method: 'remove', source }); }
  async removeScope(scope: SourceScope): Promise<void> { await this.request({ method: 'removeScope', scope }); }
  async search(query: RetrievalQuery, options?: OperationOptions): Promise<readonly Evidence[]> {
    return await this.request({ method: 'search', query }, options) as readonly Evidence[];
  }
  async findAliases(query: RetrievalQuery, options?: OperationOptions): Promise<readonly Evidence[]> {
    return await this.request({ method: 'findAliases', query }, options) as readonly Evidence[];
  }
  async followLinks(source: SourceReference, query: RetrievalQuery, options?: OperationOptions): Promise<readonly Evidence[]> {
    return await this.request({ method: 'followLinks', source, query }, options) as readonly Evidence[];
  }
  close(): Promise<void> {
    this.closing ??= this.request({ method: 'close' }).then(() => { this.closed = true; });
    return this.closing;
  }
}

export async function openSqliteRetrievalService(path: string): Promise<SqliteRetrievalService> {
  if (typeof path !== 'string' || !path.length) throw new Error('검색 저장소 경로가 필요합니다.');
  const service = new SqliteRetrievalService(new Worker(new URL('./worker.js', import.meta.url), { workerData: { path }, execArgv: [] }));
  await service.ready;
  return service;
}
