import { Worker } from 'node:worker_threads';
import type { SyncCommand, SyncValue } from './types.js';

export class SyncStore {
  private readonly worker: Worker;
  private readonly pending = new Map<number, { resolve(value: SyncValue): void; reject(error: Error): void }>();
  private readonly ready: Promise<SyncValue>;
  private nextId = 1;
  private closed = false;

  constructor(path: string, modeIds: readonly string[]) {
    this.worker = new Worker(new URL('./worker.js', import.meta.url), { workerData: { path, modeIds }, execArgv: [] });
    this.ready = new Promise((resolve, reject) => this.pending.set(0, { resolve, reject }));
    this.worker.on('message', (response: { id: number; value: SyncValue; error?: string }) => {
      const pending = this.pending.get(response.id);
      this.pending.delete(response.id);
      if (response.error) pending?.reject(new Error(response.error));
      else pending?.resolve(response.value);
    });
    this.worker.on('error', () => this.fail());
    this.worker.on('exit', () => this.fail());
  }

  private fail(): void {
    this.closed = true;
    for (const pending of this.pending.values()) pending.reject(new Error('동기화 저장소가 종료되었습니다.'));
    this.pending.clear();
  }

  async request(command: SyncCommand): Promise<SyncValue> {
    await this.ready;
    if (this.closed) throw new Error('닫힌 동기화 저장소입니다.');
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...command, id });
    });
  }

  async initialize(): Promise<void> { await this.ready; }
}
