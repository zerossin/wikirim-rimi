import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { CodexError, Protocol } from './protocol.js';

type Id = string | number;
interface Pending { method: string; resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
export interface RpcMessage { method: string; params: unknown; id?: Id }

// 대화 입력 한도 1,048,576자와 명령 출력 사본이 한 줄에 실릴 수 있다. 연결을 지키는 상한이며 내용을 고르는 기준이 아니다.
export const messageLimit = 64 * 1024 * 1024;

/** JSONL 배송은 동기적으로 처리하여 같은 입력 묶음의 연속 알림을 보존한다. */
export class CodexRpc {
  private readonly protocol = new Protocol();
  private readonly pending = new Map<Id, Pending>();
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';
  private sequence = 0;
  private failure?: Error;
  private readonly exited: Promise<void>;
  onMessage: (message: RpcMessage) => void = () => {};
  onFailure: (error: Error) => void = () => {};
  onActivity: (threadId: string) => void = () => {};

  constructor(private readonly child: ChildProcessWithoutNullStreams, private readonly timeout = 30_000) {
    this.exited = new Promise(resolve => { child.once('close', () => resolve()); });
    child.stdout.on('data', (chunk: Buffer) => this.read(chunk));
    child.stdout.once('end', () => {
      if (this.buffer || this.decoder.end()) this.fail(new CodexError('invalid-protocol', 'JSONL 메시지가 잘렸습니다.'));
    });
    child.stderr.resume(); // 로그나 인증 정보를 호출자에게 전달하지 않는다.
    child.once('error', () => this.fail(new CodexError('process-error', 'AI 실행 환경을 시작하지 못했습니다.')));
    child.once('close', () => this.fail(new CodexError('process-exited', 'AI 연결이 종료되었습니다.')));
    child.stdin.on('error', () => this.fail(new CodexError('process-error', 'AI 연결에 쓰지 못했습니다.')));
  }

  private read(chunk: Buffer): void {
    if (this.failure) return;
    try {
      this.buffer += this.decoder.write(chunk);
      let newline: number;
      while ((newline = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        this.checkSize(line);
        this.receive(JSON.parse(line));
      }
      this.checkSize(this.buffer);
    } catch (error) {
      this.fail(error instanceof CodexError ? error : new CodexError('invalid-protocol', '잘못된 JSONL 메시지입니다.'));
    }
  }

  private checkSize(text: string): void {
    if (Buffer.byteLength(text) > messageLimit) throw new CodexError('message-limit', 'AI 메시지가 크기 한도를 넘었습니다.');
  }

  private receive(value: unknown): void {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('object');
    const message = value as Record<string, unknown>;
    if (Object.hasOwn(message, 'id') && typeof message.id !== 'string' && typeof message.id !== 'number') throw new Error('id');
    if (!Object.hasOwn(message, 'method')) {
      if (!Object.hasOwn(message, 'id')) throw new Error('envelope');
      this.response(message); return;
    }
    if (typeof message.method !== 'string') throw new Error('method');
    const threadId = (message.params as { threadId?: unknown } | null | undefined)?.threadId;
    if (typeof threadId === 'string') this.onActivity(threadId);
    const direction = Object.hasOwn(message, 'id') ? 'serverRequests' : 'notifications';
    if (!this.protocol.has(direction, message.method)) {
      if (direction === 'serverRequests') this.onMessage(message as unknown as RpcMessage);
      return;
    }
    this.protocol.validate(direction, message.method, 0, message.params);
    this.onMessage(message as unknown as RpcMessage);
  }

  private response(message: Record<string, unknown>): void {
    const pending = this.pending.get(message.id as Id);
    if (!pending) return;
    const hasError = Object.hasOwn(message, 'error');
    if (hasError === Object.hasOwn(message, 'result')) throw new CodexError('invalid-protocol', 'AI 응답 결과 형식이 잘못되었습니다.');
    if (!hasError) this.protocol.validate('clientRequests', pending.method, 1, message.result);
    this.pending.delete(message.id as Id);
    clearTimeout(pending.timer);
    if (hasError) pending.reject(new CodexError('rpc-error', 'AI 서버가 요청을 처리하지 못했습니다.'));
    else pending.resolve(message.result);
  }

  private send(message: unknown): void {
    if (this.failure) throw this.failure;
    const line = JSON.stringify(message);
    this.checkSize(line);
    this.child.stdin.write(`${line}\n`);
  }

  async request<T>(method: string, params?: unknown): Promise<T> {
    this.protocol.validate('clientRequests', method, 0, params);
    if (this.failure) throw this.failure;
    const id = ++this.sequence;
    return await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new CodexError('rpc-timeout', `AI 요청 시간이 초과되었습니다: ${method}`)), this.timeout);
      this.pending.set(id, { method, resolve, reject, timer });
      try { this.send({ id, method, ...(params === undefined ? {} : { params }) }); }
      catch (error) { this.fail(error as Error); }
    }) as T;
  }

  initialized(): void { this.send({ method: 'initialized' }); }

  reply(id: Id, method: string, result: unknown): void {
    if (this.protocol.has('serverRequests', method)) this.protocol.validate('serverRequests', method, 1, result);
    this.send({ id, result });
  }

  reject(id: Id): void {
    this.send({ id, error: { code: -32601, message: '허용되지 않은 요청입니다.' } });
  }

  fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
    this.onFailure(error);
    this.child.kill();
  }

  async close(): Promise<void> {
    this.fail(new CodexError('closed', 'AI 연결을 닫았습니다.'));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([this.exited, new Promise<void>((_, reject) => {
        timer = setTimeout(() => reject(new CodexError('close-timeout', 'AI 프로세스가 종료되지 않았습니다.')), 5000);
      })]);
    } finally { clearTimeout(timer); }
  }
}
