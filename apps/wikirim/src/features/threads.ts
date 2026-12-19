import { createHash } from 'node:crypto';
import type { AiProvider, ConversationScope, Evidence, MemoryEvent, MemoryStore, ProviderTool, SourceDocument, SourceReference } from '@companion/core';
import { sameSource } from '../domain/projection.js';
import { wikirimMode } from '../prompts/world.js';
import { sourceKey } from './contracts.js';
import type { Preferences, ThreadRecord } from './preferences.js';

// 런타임이 받아 주는 입력 한 건의 길이(실측). 인계 입력만 여기에 닿을 수 있다.
const inputLimit = 1_048_576;

interface OpenInput {
  readonly scope: ConversationScope; readonly modelId: string; readonly instructions: string;
  readonly tools: readonly ProviderTool[]; readonly text: string; readonly signal: AbortSignal;
}
export interface OpenThread {
  readonly id: string;
  readonly text: string;
  readonly evidence: readonly Evidence[];
  /** 입력이 런타임에 닿은 뒤 부른다. 전송에 실패하면 다음 입력에서 다시 전달한다. */
  delivered(): Promise<void>;
}

const threadKey = (scope: ConversationScope): string => JSON.stringify([sourceKey(scope.source), scope.conversationId, scope.branchId, scope.modeId]);
const memoryLine = (event: MemoryEvent): string => `- [${event.id}] ${event.kind} (${event.status}): ${event.text}`;

/** 앱 대화 하나를 공식 대화 하나에 대응한다. 그 대화가 읽은 원문이 회수되면 기록째 버리고 새 대화로 넘긴다. */
export class ThreadFlow {
  private readonly loaded = new Set<string>();
  detach(): void { this.loaded.clear(); }
  constructor(private readonly options: {
    preferences: Preferences; memory: MemoryStore;
    documents: (scope: ConversationScope) => Promise<readonly SourceDocument[]>; mapIds: () => readonly string[];
    evidence: (scope: ConversationScope, sources: readonly SourceReference[]) => Promise<readonly Evidence[]>;
  }) {}

  async open(provider: AiProvider, input: OpenInput): Promise<OpenThread> {
    const { scope } = input;
    const { canonOnly } = wikirimMode(scope.modeId);
    const documents = (await this.options.documents(scope)).filter((doc) => !canonOnly || doc.isEffectiveCanon);
    const memories = await this.options.memory.getCurrent(scope);
    const thread = await this.thread(provider, input, documents, memories);
    const core = documents.filter((doc) => this.options.mapIds().includes(doc.source.documentId));
    const text = thread.introduced ? continued(thread, memories, input.text) : await this.introduction(scope, core, memories, input.text);
    // 기억은 출처 문서의 내용을 담을 수 있으므로 전달하기 전에 읽은 문서로 남긴다.
    await this.remember(scope, { reads: memories.filter((event) => !thread.memories.includes(event.id)).flatMap((event) => event.sources),
      listed: thread.introduced ? [] : core.map((doc) => doc.source.documentId) });
    const evidence = await this.options.evidence(scope, thread.reads);
    return { id: thread.id, text, evidence, delivered: async () => {
      thread.memories = memories.map((event) => event.id);
      thread.introduced = true;
      await this.options.preferences.save();
    } };
  }

  private async thread(provider: AiProvider, input: OpenInput, documents: readonly SourceDocument[], memories: readonly MemoryEvent[]): Promise<ThreadRecord> {
    const threads = this.options.preferences.data.threads;
    const key = threadKey(input.scope);
    const old = threads[key];
    const config = createHash('sha256').update(JSON.stringify([input.instructions, input.tools])).digest('hex');
    if (old && old.config === config && !await this.recalled(old, input.scope, documents, memories) && await this.attach(provider, old.id, input.signal)) return old;
    const conversation = await provider.startConversation({ modelId: input.modelId, instructions: input.instructions, tools: input.tools }, { signal: input.signal });
    this.loaded.add(conversation.id);
    const created: ThreadRecord = { id: conversation.id, reads: [], listed: [], memories: [], config, introduced: false };
    threads[key] = created;
    await this.options.preferences.save();
    // 옛 기록은 다시 쓰이지 않는다. 지우지 못해도 새 대화는 그 내용을 갖지 않는다.
    if (old) { this.loaded.delete(old.id); await provider.deleteConversation(old.id).catch(() => {}); }
    return created;
  }

  /** 읽은 판이 현재 자료에 그대로 있고, 전달한 기억이 명시적 대체 없이 사라지지 않았을 때만 이어 간다. */
  private async recalled(thread: ThreadRecord, scope: ConversationScope, documents: readonly SourceDocument[], memories: readonly MemoryEvent[]): Promise<boolean> {
    if (thread.reads.some((source) => !documents.some((doc) => sameSource(doc.source, source)))) return true;
    if (thread.listed.some((id) => !documents.some((doc) => doc.source.documentId === id))) return true;
    const gone = thread.memories.filter((id) => !memories.some((event) => event.id === id));
    if (!gone.length) return false;
    const events = await this.options.memory.listEvents(scope);
    return gone.some((id) => !events.some((event) => event.replacesId === id));
  }

  private async attach(provider: AiProvider, id: string, signal: AbortSignal): Promise<boolean> {
    if (this.loaded.has(id)) return true;
    try { await provider.resumeConversation(id, { signal }); }
    catch { signal.throwIfAborted(); return false; }
    this.loaded.add(id);
    return true;
  }

  /** AI 답변은 회수된 원문을 담을 수 있어 옮기지 않는다. 사용자 발화와 현재 기억만 옮긴다. */
  private async introduction(scope: ConversationScope, core: readonly SourceDocument[], memories: readonly MemoryEvent[], text: string): Promise<string> {
    const world = JSON.stringify({ rootWikiId: scope.source.rootId, viewWikiId: scope.source.viewId, canonOnly: wikirimMode(scope.modeId).canonOnly,
      coreDocuments: core.map((doc) => ({ documentId: doc.source.documentId, revisionId: doc.source.revisionId, title: doc.title })) });
    const head = `세계관 정보: ${world}${memories.length ? `\n\n현재 기억:\n${memories.map(memoryLine).join('\n')}` : ''}`;
    const tail = `사용자 입력:\n${text}`;
    const said = (await this.options.memory.listMessages(scope, Number.MAX_SAFE_INTEGER)).filter((message) => message.role === 'user').map((message) => message.text);
    return [head, ...history(said, inputLimit - head.length - tail.length), tail].join('\n\n');
  }

  async remember(scope: ConversationScope, input: { readonly reads: readonly SourceReference[]; readonly listed: readonly string[] }): Promise<void> {
    const thread = this.options.preferences.data.threads[threadKey(scope)];
    if (!thread) throw new Error('이어 갈 대화를 찾을 수 없습니다.');
    let changed = false;
    for (const source of input.reads) if (!thread.reads.some((old) => sameSource(old, source))) { thread.reads.push(source); changed = true; }
    for (const id of input.listed) if (!thread.listed.includes(id)) { thread.listed.push(id); changed = true; }
    if (changed) await this.options.preferences.save();
  }

  /** 계정이 바뀌면 다른 계정의 대화를 이어 가지 않는다. 지우지 못한 대화도 다시 쓰지 않는다. */
  async forget(provider: AiProvider): Promise<void> {
    const threads = this.options.preferences.data.threads;
    for (const [key, thread] of Object.entries(threads)) {
      await provider.deleteConversation(thread.id).catch(() => {});
      delete threads[key];
    }
    this.loaded.clear();
    await this.options.preferences.save();
  }
}

function continued(thread: ThreadRecord, memories: readonly MemoryEvent[], text: string): string {
  const added = memories.filter((event) => !thread.memories.includes(event.id));
  const removed = thread.memories.filter((id) => !memories.some((event) => event.id === id));
  if (!added.length && !removed.length) return text;
  return ['기억이 바뀌었습니다.', ...added.map(memoryLine), ...removed.map((id) => `- [${id}] 철회되었거나 대체되었습니다.`), '', '사용자 입력:', text].join('\n');
}

/** 최근 발화부터 입력 한도 안에 담고 빠진 사실을 적는다. */
function history(said: readonly string[], room: number): string[] {
  const label = '이전 사용자 발화:\n';
  const notice = (count: number) => `(오래된 발화 ${count}건은 입력 한도로 옮기지 못했습니다.)\n`;
  let used = label.length + notice(said.length).length + 4;
  let first = said.length;
  while (first > 0 && used + said[first - 1]!.length + 2 <= room) used += said[--first]!.length + 2;
  if (first === said.length) return first ? [`${label}${notice(first)}`.trimEnd()] : [];
  return [`${label}${first ? notice(first) : ''}${said.slice(first).join('\n\n')}`];
}
