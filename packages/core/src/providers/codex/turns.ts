import type { JsonValue, OperationOptions } from '../../contracts/common.js';
import type { AiEvent, AiFileChange, AiPromptAnswer } from '../../contracts/provider.js';
import type { ConversationRecord } from './conversations.js';
import { declineReply, promptMethods, promptReply, readPrompt, type PendingPrompt } from './prompts.js';
import { aborted, CodexError } from './protocol.js';
import { EventQueue } from './queue.js';
import { messageLimit, type CodexRpc, type RpcMessage } from './rpc.js';

interface Turn { id: string; status: string; error?: { codexErrorInfo?: unknown } | null }
interface Item { type: string; id: string; agentThreadId?: string; changes?: readonly { path: string; kind: { type: AiFileChange['kind']; move_path?: string | null }; diff: string }[] }
interface Params {
  threadId: string; turnId?: string | null; turn?: Turn; delta?: string; callId?: string; tool?: string; namespace?: string | null; arguments?: JsonValue;
  item?: Item; requestId?: string | number; goal?: { status: string };
}
interface Active {
  id?: string; last?: string; readonly queue: EventQueue<AiEvent>; readonly record: ConversationRecord;
  readonly model?: string; readonly effort?: string;
  readonly pending: Map<string, string | number>; readonly seen: Set<string>; readonly turns: Set<string>;
  readonly prompts: Map<string, PendingPrompt>; readonly changes: Map<string, readonly AiFileChange[]>;
  readonly early: RpcMessage[]; earlyBytes: number; terminal: boolean; stopRequested: boolean; disposed: boolean; stop?: Promise<void>;
  idle?: ReturnType<typeof setTimeout>; continuation?: ReturnType<typeof setTimeout>;
}
export interface TurnOptions {
  /** 앱이 만들거나 재개한 대화인가. 이 대화의 앱 밖 차례는 사용량을 쓰기 전에 멈춘다. */
  readonly isOwn: (threadId: string) => boolean;
  readonly idleTimeoutMs?: number;
}

const idleTimeoutMs = 600_000;
// 목표가 활성이면 런타임이 곧바로 다음 차례를 시작한다. 시작하지 않으면 응답을 끝낸다.
const continuationMs = 5_000;

export class Turns {
  private readonly active = new Map<string, Active>();
  /** 하위 대화 → 앱이 시작한 대화. 런타임이 자식의 thread/started를 보내지 않아 부모 항목에서 연결한다. */
  private readonly parents = new Map<string, string>();
  private readonly running = new Map<string, string>();
  private readonly goals = new Set<string>();

  constructor(private readonly rpc: CodexRpc, private readonly options: TurnOptions) {}

  respond(record: ConversationRecord, input: { readonly text: string; readonly modelId?: string; readonly effort?: string }, options?: OperationOptions): AsyncIterableIterator<AiEvent> {
    const active: Active = { record, queue: new EventQueue(), pending: new Map(), seen: new Set(), turns: new Set(), prompts: new Map(), changes: new Map(), early: [], earlyBytes: 0, terminal: false, stopRequested: false, disposed: false,
      ...(input.modelId ? { model: input.modelId } : {}), ...(input.effort ? { effort: input.effort } : {}) };
    const iterator = this.stream(active, input.text, options);
    // 생성기의 return/throw는 진행 중인 next 뒤에 예약되므로 대기열을 먼저 닫는다.
    const dispose = () => { active.disposed = true; active.stopRequested = true; active.queue.finish(); };
    return {
      [Symbol.asyncIterator]() { return this; },
      next: () => iterator.next(),
      return: async value => {
        dispose();
        const result = await iterator.return(value);
        await active.stop;
        return result;
      },
      throw: error => { dispose(); return iterator.throw(error); },
    };
  }

  private async *stream(active: Active, text: string, options?: OperationOptions): AsyncGenerator<AiEvent, void> {
    aborted(options?.signal);
    const { record } = active;
    if (this.active.has(record.id)) throw new CodexError('turn-active', '이 대화에서 이미 응답 중입니다.');
    this.active.set(record.id, active);
    const cancel = () => { active.stopRequested = true; void this.stop(active).catch(error => active.queue.finish(error as Error)); };
    options?.signal?.addEventListener('abort', cancel, { once: true });
    try {
      // 진행 중 차례가 있으면 런타임은 입력을 그 차례에 합치고 같은 식별자를 돌려준다.
      const result = await this.rpc.request<{ turn: Turn }>('turn/start', {
        threadId: record.id, input: [{ type: 'text', text, text_elements: [] }],
        ...(active.model ? { model: active.model } : {}), ...(active.effort ? { effort: active.effort } : {}),
      });
      this.begin(active, result.turn.id);
      for (const message of active.early.splice(0)) this.handle(message);
      this.arm(active);
      if (active.stopRequested) await this.stop(active);
      let next: IteratorResult<AiEvent>;
      while (!(next = await active.queue.next()).done) {
        if (active.disposed) return;
        yield next.value;
      }
    } finally {
      options?.signal?.removeEventListener('abort', cancel);
      try { if (!active.terminal && (active.id || active.continuation)) await this.stop(active); }
      finally { this.active.delete(record.id); this.release(active); active.queue.finish(); }
    }
  }

  private begin(active: Active, turnId: string): void {
    active.id = turnId;
    active.last = turnId;
    active.turns.add(turnId);
  }

  handle(message: RpcMessage): void {
    const params = (message.params ?? {}) as Params;
    if (!params.threadId) {
      this.unscoped(message, params);
      return;
    }
    // 시계 도구의 조회는 차례 상태와 무관하고 시각만 돌려주므로 바로 답한다.
    if (message.method === 'currentTime/read') { this.rpc.reply(message.id!, message.method, { currentTimeAt: Math.floor(Date.now() / 1000) }); return; }
    if (message.method === 'turn/started') this.running.set(params.threadId, params.turn!.id);
    if (message.method === 'turn/completed') this.running.delete(params.threadId);
    const parent = this.parents.get(params.threadId);
    if (parent !== undefined) { this.fromChild(parent, message, params); return; }
    if (message.method === 'thread/goal/updated' || message.method === 'thread/goal/cleared') { this.goal(params); return; }
    const active = this.active.get(params.threadId);
    if (!active || active.terminal) { this.outside(message, params); return; }
    this.route(active, message, params);
  }

  /** 인수가 생략된 연결 단위 승인도 같은 경로에서 시작 확인을 기다린 뒤 현재 차례로 전달한다. */
  private unscoped(message: RpcMessage, params: Params): void {
    if (message.id === undefined) return;
    const active = this.active.size === 1 ? this.active.values().next().value : undefined;
    if (!active || active.terminal) { this.refuse(message); return; }
    this.route(active, message, params);
  }

  /** 처리할 앱 차례가 없으면 묻지 못하므로 거절하고, 보이지 않는 사용량이 생기지 않게 멈춘다. */
  private outside(message: RpcMessage, params: Params): void {
    if (message.id !== undefined) { this.refuse(message); return; }
    if (message.method === 'turn/started' && this.options.isOwn(params.threadId)) this.halt(params.threadId, params.turn!.id);
  }

  private fromChild(parent: string, message: RpcMessage, params: Params): void {
    const active = this.active.get(parent);
    if (!active || active.terminal) {
      this.refuse(message);
      if (message.method === 'turn/started') this.halt(params.threadId, params.turn!.id);
      return;
    }
    this.observe(active, params);
    if (message.method === 'serverRequest/resolved') this.resolved(active, params);
    if (message.id === undefined) return;
    if (message.method === 'item/tool/call') { this.rpc.reject(message.id); return; }
    this.prompt(active, message);
  }

  private route(active: Active, message: RpcMessage, params: Params): void {
    if (!active.id && !active.continuation) { this.buffer(active, message); return; }
    if (message.method === 'serverRequest/resolved') { this.resolved(active, params); return; }
    if (active.continuation) { this.between(active, message, params); return; }
    const turnId = params.turn?.id ?? params.turnId;
    if (turnId !== active.id && !(turnId == null && message.id !== undefined)) { this.refuse(message); return; }
    this.observe(active, params);
    if (message.method === 'item/tool/call') this.tool(active, message.id!, params);
    if (message.id !== undefined && message.method !== 'item/tool/call') this.prompt(active, message);
    if (message.method === 'item/agentMessage/delta') active.queue.push({ type: 'text-delta', turnId: active.id!, text: params.delta! });
    if (message.method === 'turn/completed') this.complete(active, params.turn!);
  }

  private buffer(active: Active, message: RpcMessage): void {
    active.earlyBytes += Buffer.byteLength(JSON.stringify(message));
    if (active.early.length >= 4096 || active.earlyBytes > messageLimit) throw new CodexError('stream-limit', '응답 대기 한도를 넘었습니다.');
    active.early.push(message);
  }

  private between(active: Active, message: RpcMessage, params: Params): void {
    this.refuse(message);
    if (message.method !== 'turn/started') return;
    clearTimeout(active.continuation);
    delete active.continuation;
    this.begin(active, params.turn!.id);
    delete active.stop;
    if (active.stopRequested) void this.stop(active).catch(() => {});
  }

  private observe(active: Active, params: Params): void {
    const item = params.item;
    if (!item) return;
    if (item.type === 'subAgentActivity' && item.agentThreadId) this.parents.set(item.agentThreadId, active.record.id);
    if (item.type === 'fileChange' && item.changes) {
      active.changes.set(item.id, item.changes.map(change => ({ path: change.path, kind: change.kind.type, diff: change.diff,
        ...(change.kind.move_path ? { movePath: change.kind.move_path } : {}) })));
    }
  }

  private tool(active: Active, requestId: string | number, params: Params): void {
    if (active.stopRequested || params.namespace || !active.record.tools.some(tool => tool.name === params.tool) || active.seen.has(params.callId!)) {
      this.rpc.reject(requestId); return;
    }
    clearTimeout(active.idle);
    active.seen.add(params.callId!);
    active.pending.set(params.callId!, requestId);
    active.queue.push({ type: 'tool-call', turnId: active.id!, callId: params.callId!, name: params.tool!, arguments: params.arguments! });
  }

  private prompt(active: Active, message: RpcMessage): void {
    const id = String(message.id);
    const params = (message.params ?? {}) as Parameters<typeof readPrompt>[2];
    const prompt = active.stopRequested ? null : readPrompt(message.method, id, params, active.changes);
    if (!prompt) { this.refuse(message); return; }
    clearTimeout(active.idle);
    active.prompts.set(id, { requestId: message.id!, method: message.method, prompt, ...(params.permissions === undefined ? {} : { permissions: params.permissions }) });
    active.queue.push({ type: 'prompt', turnId: active.last!, prompt });
  }

  private resolved(active: Active, params: Params): void {
    const id = String(params.requestId);
    if (!active.prompts.delete(id)) return;
    active.queue.push({ type: 'prompt-resolved', turnId: active.last!, promptId: id });
    this.arm(active);
  }

  private goal(params: Params): void {
    const running = params.goal?.status === 'active';
    if (!this.options.isOwn(params.threadId)) return;
    const active = this.active.get(params.threadId);
    if (!running) {
      this.goals.delete(params.threadId);
      if (active?.continuation) this.end(active, { type: 'completed', turnId: active.last! });
      return;
    }
    this.goals.add(params.threadId);
    // 재개한 대화의 남은 목표는 런타임이 스스로 돌린다. 앱 차례 밖에서 돌지 않게 지운다.
    if (!active || active.terminal || active.stopRequested) this.dropGoal(params.threadId);
  }

  private dropGoal(threadId: string): void {
    this.goals.delete(threadId);
    void this.rpc.request('thread/goal/clear', { threadId }).catch(() => {});
  }

  private complete(active: Active, turn: Turn): void {
    if (!['completed', 'interrupted', 'failed'].includes(turn.status)) throw new CodexError('turn-status', '응답 종료 상태가 잘못되었습니다.');
    if (turn.status === 'completed' && this.goals.has(active.record.id) && !active.stopRequested) {
      this.decline(active);
      delete active.id;
      active.continuation = setTimeout(() => this.end(active, { type: 'completed', turnId: turn.id }), continuationMs);
      active.continuation.unref();
      return;
    }
    if (turn.status !== 'failed') { this.end(active, { type: turn.status === 'completed' ? 'completed' : 'interrupted', turnId: turn.id }); return; }
    const limited = turn.error?.codexErrorInfo === 'usageLimitExceeded';
    this.end(active, { type: 'error', turnId: turn.id, code: limited ? 'usage-limit' : 'turn-failed',
      message: limited ? '사용 한도에 도달했습니다.' : 'AI 응답을 완료하지 못했습니다.' });
  }

  private end(active: Active, event: AiEvent): void {
    active.terminal = true;
    this.release(active);
    this.haltChildren(active.record.id);
    active.queue.push(event);
    active.queue.finish();
  }

  async submit(conversationId: string, callId: string, result: JsonValue): Promise<void> {
    const active = this.active.get(conversationId);
    const requestId = active?.pending.get(callId);
    if (requestId === undefined || !active || active.terminal) throw new CodexError('unknown-tool-call', '현재 대화에서 대기 중인 도구 호출이 아닙니다.');
    this.rpc.reply(requestId, 'item/tool/call', { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(result) }] });
    active.pending.delete(callId);
    this.arm(active);
  }

  async answer(conversationId: string, promptId: string, answer: AiPromptAnswer): Promise<void> {
    const active = this.active.get(conversationId);
    const pending = active?.prompts.get(promptId);
    if (!pending || !active || active.terminal) throw new CodexError('unknown-prompt', '현재 대화에서 대기 중인 요청이 아닙니다.');
    this.rpc.reply(pending.requestId, pending.method, promptReply(pending, answer));
    active.prompts.delete(promptId);
    this.arm(active);
  }

  async interrupt(conversationId: string, turnId: string): Promise<void> {
    const active = this.active.get(conversationId);
    if (!active || !active.turns.has(turnId)) throw new CodexError('unknown-turn', '현재 대화의 응답이 아닙니다.');
    active.stopRequested = true;
    await this.stop(active);
  }

  private async stop(active: Active): Promise<void> {
    if (active.terminal) return;
    const threadId = active.record.id;
    if (this.goals.has(threadId)) this.dropGoal(threadId);
    if (active.continuation) { this.end(active, { type: 'interrupted', turnId: active.last! }); return; }
    if (!active.id) return;
    if (!active.stop) {
      this.decline(active);
      this.haltChildren(threadId);
      active.stop = this.rpc.request<void>('turn/interrupt', { threadId, turnId: active.id });
    }
    await active.stop;
  }

  /** 부모를 중단해도 하위 대화는 계속 돌므로 직접 멈춘다. 실패는 이미 끝난 차례다. */
  private halt(threadId: string, turnId: string): void {
    void this.rpc.request('turn/interrupt', { threadId, turnId }).catch(() => {});
  }

  private haltChildren(parent: string): void {
    for (const [child, owner] of this.parents) {
      const turnId = this.running.get(child);
      if (owner === parent && turnId) this.halt(child, turnId);
    }
  }

  private refuse(message: RpcMessage): void {
    if (message.id === undefined) return;
    if (promptMethods.has(message.method)) this.rpc.reply(message.id, message.method, declineReply(message.method));
    else this.rpc.reject(message.id);
  }

  private decline(active: Active): void {
    for (const id of active.pending.values()) {
      try { this.rpc.reply(id, 'item/tool/call', { success: false, contentItems: [{ type: 'inputText', text: '도구 호출을 취소했습니다.' }] }); }
      catch { /* 연결이 이미 닫혔으면 서버가 도구 대기도 종료한다. */ }
    }
    active.pending.clear();
    for (const { requestId, method } of active.prompts.values()) {
      try { this.rpc.reply(requestId, method, declineReply(method)); }
      catch { /* 연결이 이미 닫혔으면 서버가 요청 대기도 종료한다. */ }
    }
    active.prompts.clear();
  }

  private release(active: Active): void {
    clearTimeout(active.idle);
    clearTimeout(active.continuation);
    delete active.continuation;
    this.decline(active);
  }

  /** 도구 실행과 사용자 답을 기다리는 동안에는 재지 않는다. 그 대기는 각자의 제한과 사용자 중단이 맡는다. */
  private arm(active: Active): void {
    clearTimeout(active.idle);
    if (active.terminal || !active.last || active.pending.size || active.prompts.size) return;
    active.idle = setTimeout(() => this.expire(active), this.options.idleTimeoutMs ?? idleTimeoutMs);
    active.idle.unref();
  }

  private expire(active: Active): void {
    if (active.terminal) return;
    active.stopRequested = true;
    const turnId = active.last!;
    void this.stop(active).catch(() => {});
    if (!active.terminal) this.end(active, { type: 'error', turnId, code: 'turn-timeout', message: 'AI 응답이 오래 멈춰 중단했습니다.' });
  }

  /** 메시지 하나마다 불린다. 스키마 밖 알림과 하위 대화의 활동도 진행으로 친다. */
  touch(threadId: string): void {
    const active = this.active.get(this.parents.get(threadId) ?? threadId);
    if (active) this.arm(active);
  }

  hasActive(id: string): boolean { return this.active.has(id); }

  forget(id: string): void {
    this.goals.delete(id);
    this.running.delete(id);
    for (const [child, owner] of this.parents) if (owner === id) { this.parents.delete(child); this.running.delete(child); }
  }

  fail(error: Error): void {
    for (const active of this.active.values()) {
      active.terminal = true;
      clearTimeout(active.idle);
      clearTimeout(active.continuation);
      active.pending.clear();
      active.prompts.clear();
      active.queue.finish(error);
    }
  }
}
