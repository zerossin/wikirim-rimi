import { randomUUID } from 'node:crypto';
import { abortable } from '@companion/core';
import type { AiEvent, AiPrompt, AiPromptAnswer, AiProvider, ConversationScope, Evidence, JsonValue, MemoryStore, Message, ToolContext, ToolRegistry } from '@companion/core';
import { sameScope, sourceKey } from './contracts.js';
import { worldInstructions, wikirimMode } from '../prompts/world.js';
import type { ToolResults } from './results.js';
import type { OpenThread, ThreadFlow } from './threads.js';
import type { ToolSources } from './world.js';

interface ActiveTurn {
  readonly scope: ConversationScope;
  readonly controller: AbortController;
  prompts: readonly AiPrompt[];
  conversationId?: string;
  turnId?: string;
  done?: Promise<void>;
}
interface Reply { message: Message }

const toolTimeoutMs = 60_000;

/** 화면·저장소의 대화 범위를 제공자 실행 범위보다 우선한다. 무엇을 읽을지는 모델이 도구로 정한다. */
export class ChatFlow {
  private active: ActiveTurn | null = null;
  private readonly listeners = new Set<(message: Message) => void>();
  constructor(private readonly options: {
    memory: MemoryStore; provider: () => Promise<AiProvider>; scope: () => ConversationScope | null;
    registry: () => ToolRegistry; context: () => ToolContext; model: () => string; effort: () => string;
    threads: ThreadFlow; results: ToolResults; toolTimeoutMs?: number;
    changeNote: () => string;
    toolSources: (name: string, result: JsonValue, scope: ConversationScope, args: unknown) => Promise<ToolSources>;
    ready: () => Promise<void>; changed: () => void; notice: (text: string) => void;
  }) {}
  get responding(): boolean { return this.active !== null; }
  get prompts(): readonly AiPrompt[] { return this.active?.prompts ?? []; }
  onMessage(listener: (message: Message) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private emit(message: Message): void { for (const listener of this.listeners) listener(message); }
  async send(input: { scope: ConversationScope; text: string }): Promise<void> {
    if (this.active || !sameScope(input.scope, this.options.scope()) || !input.text.trim() || input.text.length > 32_768) throw new Error('지금 메시지를 보낼 수 없습니다.');
    const active: ActiveTurn = { scope: structuredClone(input.scope), controller: new AbortController(), prompts: [] };
    this.active = active; this.options.changed();
    active.done = this.run(active, input.text).finally(() => { if (this.active === active) this.active = null; this.options.changed(); });
    return active.done;
  }
  private assertCurrent(active: ActiveTurn): void {
    active.controller.signal.throwIfAborted();
    if (this.active !== active || !sameScope(active.scope, this.options.scope())) throw new Error('대화 범위가 바뀌었습니다.');
  }
  private async run(active: ActiveTurn, text: string): Promise<void> {
    let reply: Reply | undefined;
    let accepted = false;
    try {
      const { provider, opened } = await this.prepare(active, text);
      const user: Message = { id: randomUUID(), scope: active.scope, role: 'user', text, createdAt: new Date().toISOString(), evidence: [] };
      await this.options.memory.appendMessage(user); accepted = true;
      this.assertCurrent(active); this.emit(user);
      // 공식 기록의 이전 조회도 이번 답변에 쓰일 수 있다. 기억을 만들 때까지 의존성을 보존한다.
      reply = { message: { ...user, id: randomUUID(), role: 'assistant', text: '', evidence: opened.evidence } };
      await this.consume(provider, active, opened, reply);
    } catch {
      if (!accepted) throw new Error('메시지를 보내지 못했습니다. 연결과 자료 준비 상태를 확인하세요.');
      if (reply) reply.message = { ...reply.message, text: `${reply.message.text}\n${active.controller.signal.aborted ? '[응답 중단]' : '[응답을 완료하지 못했습니다. 다시 질문하세요.]'}` };
    } finally {
      active.prompts = [];
      this.options.results.clear();
      if (reply) await this.finishReply(reply, active);
    }
  }
  private async prepare(active: ActiveTurn, text: string) {
    await this.options.ready(); this.assertCurrent(active);
    const provider = await this.options.provider(); this.assertCurrent(active);
    const tools = this.options.registry().listForModel(this.options.context());
    const instructions = `${worldInstructions}\n${wikirimMode(active.scope.modeId).instructions}`;
    const opened = await this.options.threads.open(provider, { scope: active.scope, modelId: this.options.model(), instructions, tools, text: this.options.changeNote() + text, signal: active.controller.signal });
    active.conversationId = opened.id; this.assertCurrent(active);
    return { provider, opened };
  }
  private async consume(provider: AiProvider, active: ActiveTurn, opened: OpenThread, reply: Reply): Promise<void> {
    let terminal = false; let delivered = false;
    const effort = this.options.effort();
    const input = { conversationId: opened.id, text: opened.text, modelId: this.options.model(), ...(effort ? { effort } : {}) };
    for await (const event of provider.respond(input, { signal: active.controller.signal })) {
      this.assertCurrent(active); active.turnId = event.turnId;
      if (!delivered) { delivered = true; await opened.delivered(); }
      await this.receive(provider, active, event, reply);
      if (event.type === 'completed' || event.type === 'interrupted') terminal = true;
    }
    if (!terminal) throw new Error('응답 종료를 확인하지 못했습니다.');
  }
  private async receive(provider: AiProvider, active: ActiveTurn, event: AiEvent, reply: Reply): Promise<void> {
    switch (event.type) {
      case 'text-delta': reply.message = { ...reply.message, text: reply.message.text + event.text }; this.emit(reply.message); return;
      case 'tool-call': await this.toolResult(provider, event, active, reply); return;
      case 'prompt': active.prompts = [...active.prompts, event.prompt]; this.options.changed(); return;
      case 'prompt-resolved': this.settle(active, event.promptId); return;
      case 'error': throw new Error('AI 응답을 완료하지 못했습니다.');
      case 'interrupted': reply.message = { ...reply.message, text: `${reply.message.text}\n[응답 중단]` }; return;
      default:
    }
  }
  private settle(active: ActiveTurn, id: string): void {
    active.prompts = active.prompts.filter((prompt) => prompt.id !== id);
    this.options.changed();
  }
  private async finishReply(reply: Reply, active: ActiveTurn): Promise<void> {
    const message = reply.message.text.trim() ? reply.message : { ...reply.message, text: '[표시할 응답이 없습니다.]' };
    await this.options.memory.appendMessage(message);
    if (sameScope(active.scope, this.options.scope())) this.emit(message);
  }
  private async toolResult(provider: AiProvider, call: Extract<AiEvent, { type: 'tool-call' }>, active: ActiveTurn, reply: Reply): Promise<void> {
    const timeout = AbortSignal.timeout(this.options.toolTimeoutMs ?? toolTimeoutMs);
    let result: JsonValue;
    let evidence = reply.message.evidence;
    try {
      const signal = AbortSignal.any([active.controller.signal, timeout]);
      const value = await abortable(this.options.registry().executeModel(call.name, call.arguments, this.options.context(), { signal }), signal);
      const sources = await this.options.toolSources(call.name, value, active.scope, call.arguments);
      evidence = mergeEvidence(evidence, sources.evidence, active.scope);
      // 읽은 문서를 먼저 기록해야 저장에 실패한 원문이 회수 판단 없이 대화에 남지 않는다.
      await this.options.threads.remember(active.scope, sources);
      result = this.options.results.page(value);
    } catch {
      result = { error: timeout.aborted ? '도구 실행 시간이 초과되었습니다. 범위를 좁히거나 다시 시도하세요.' : '현재 범위에서 이 도구를 실행할 수 없습니다. 입력과 권한을 확인하세요.' };
    }
    this.assertCurrent(active);
    if (evidence !== reply.message.evidence) {
      reply.message = { ...reply.message, evidence }; this.emit(reply.message);
    }
    await provider.submitToolResult({ conversationId: active.conversationId!, callId: call.callId, result });
  }
  async answerPrompt(id: string, answer: AiPromptAnswer): Promise<void> {
    const active = this.active;
    if (!active?.conversationId || !active.prompts.some((prompt) => prompt.id === id)) throw new Error('현재 대기 중인 요청이 아닙니다.');
    const provider = await this.options.provider();
    await provider.answerPrompt({ conversationId: active.conversationId, promptId: id, answer });
    this.settle(active, id);
  }
  async interrupt(): Promise<void> {
    const active = this.active;
    if (!active) return;
    active.controller.abort();
    if (active.conversationId && active.turnId) {
      const provider = await this.options.provider();
      try { await provider.interrupt(active.conversationId, active.turnId); } catch { this.options.notice('응답 중단을 요청했습니다.'); }
    }
    await active.done;
  }
}

/** 현재 자료에 결속한 도구 결과의 출처를 보존한다. 원격 도구의 임의 근거 필드는 쓰지 않는다. */
function mergeEvidence(previous: readonly Evidence[], value: unknown, scope: ConversationScope): readonly Evidence[] {
  if (!Array.isArray(value)) throw new Error('자료 근거를 확인할 수 없습니다.');
  if (!value.length) return previous;
  const added = structuredClone(value) as unknown as readonly Evidence[];
  for (const item of added) {
    if (sourceKey(item.source.scope) !== sourceKey(scope.source)) throw new Error('현재 범위 밖의 검색 근거입니다.');
  }
  return [...new Map([...previous, ...added].map((item) => [JSON.stringify([sourceKey(item.source.scope),
    item.source.documentId, item.source.revisionId, item.source.sourceViewId, item.source.version, item.excerpt]), item])).values()];
}
