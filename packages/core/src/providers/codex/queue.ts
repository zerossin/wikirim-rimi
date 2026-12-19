import { CodexError } from './protocol.js';

/** 대기자는 값을 소비하는 즉시 제거한다. 종료 전에 도착한 조각도 순서대로 읽는다. */
export class EventQueue<T> {
  private readonly values: T[] = [];
  private wake: (() => void) | undefined;
  private ended = false;
  private error?: Error;
  private bytes = 0;

  push(value: T): void {
    if (this.ended) return;
    this.bytes += Buffer.byteLength(JSON.stringify(value));
    if (this.values.length >= 4096 || this.bytes > 4 * 1024 * 1024) {
      throw new CodexError('stream-limit', '응답을 읽는 속도가 너무 느려 연결을 종료했습니다.');
    }
    this.values.push(value);
    this.notify();
  }

  finish(error?: Error): void {
    this.ended = true;
    if (error) this.error = error;
    this.notify();
  }

  private notify(): void { const wake = this.wake; this.wake = undefined; wake?.(); }

  async next(): Promise<IteratorResult<T>> {
    while (!this.values.length && !this.ended) await new Promise<void>(resolve => { this.wake = resolve; });
    if (this.values.length) {
      const value = this.values.shift()!;
      this.bytes -= Buffer.byteLength(JSON.stringify(value));
      return { done: false, value };
    }
    if (this.error) throw this.error;
    return { done: true, value: undefined };
  }
}
