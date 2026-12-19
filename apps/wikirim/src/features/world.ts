import type { ConversationScope, Evidence, Message, JsonValue, McpConnection, MemoryStore, RetrievalService, SourceDocument, SourceReference, SourceScope, SyncEngine, SyncState, ToolContext, ToolRegistry } from '@companion/core';
import { ApprovalLedger } from '@companion/core';
import { WikirimSourceAdapter } from '../domain/source.js';
import { documentProvenance } from '../domain/context.js';
import { sameSource } from '../domain/projection.js';
import { wikirimMode } from '../prompts/world.js';
import { positiveId, record, sameScope, sourceKey, string, structured } from './contracts.js';
import { webLink } from './links.js';
import { WorldReader } from './reading.js';
import { pageText, type ToolResults } from './results.js';
import { wikirimTools } from './tools.js';
import type { WikiConnection } from './connection.js';
import type { Preferences } from './preferences.js';

/** 도구 결과에서 얻은 표시용 근거와, 그 결과로 공식 대화 기록에 남는 문서. */
export interface ToolSources {
  readonly evidence: readonly Evidence[];
  readonly reads: readonly SourceReference[];
  readonly listed: readonly string[];
}
const noSources: ToolSources = { evidence: [], reads: [], listed: [] };
const firstExcerpt = 800;

export class WorldFlow {
  private remote: McpConnection | null = null;
  private tools: ToolRegistry | null = null;
  private adapter: WikirimSourceAdapter | null = null;
  private running: Promise<void> | null = null;
  private selection = 0;
  private readonly reader: WorldReader;
  readonly approvals = new ApprovalLedger();
  constructor(private readonly options: {
    connection: WikiConnection; preferences: Preferences; sync: SyncEngine; retrieval: RetrievalService; memory: MemoryStore; results: ToolResults;
    context: () => ToolContext | null; changed: () => void; notice: (message: string) => void;
    comparison: (value: Record<string, unknown>, context: ToolContext) => Promise<void>;
  }) { this.reader = new WorldReader(options); }
  get source(): SourceScope | null { return this.options.preferences.data.source; }
  get syncing(): boolean { return this.running !== null; }
  get mapIds(): readonly string[] { return this.source ? this.options.preferences.data.maps[sourceKey(this.source)] ?? [] : []; }
  registry(): ToolRegistry { if (!this.tools) throw new Error('자료 연결을 준비하세요.'); return this.tools; }
  current(context: ToolContext): boolean {
    const current = this.options.context();
    return !!current && current.connectionId === context.connectionId && sameScope(current.scope, context.scope);
  }
  async select(rootId: string, viewId: string, eager = true): Promise<void> {
    positiveId(rootId); positiveId(viewId);
    this.assertTree(rootId, viewId);
    await this.closeRemote();
    this.options.preferences.data.source = { serverId: this.options.connection.serverUrl, accountId: this.options.connection.accountId, rootId, viewId };
    await this.options.preferences.save();
    if(eager) await this.prepare();
  }
  private assertTree(rootId: string, viewId: string): void {
    const rows = new Map(this.options.connection.wikis.map((wiki) => [wiki.id, wiki]));
    const seen = new Set<string>();
    let id: string | null = viewId;
    while (id && !seen.has(id)) {
      if (id === rootId && rows.has(rootId)) return;
      seen.add(id); id = rows.get(id)?.parentId ?? null;
    }
    throw new Error('선택한 숲에 포함된 조회 위키를 선택하세요.');
  }
  async prepare(): Promise<void> {
    const source = this.source;
    if (!source) return;
    const generation = ++this.selection;
    this.options.connection.assertSource(source);
    const remote = this.options.connection.createMcp(source, (context) => this.current(context));
    this.remote = remote;
    try {
      await remote.connect();
      const tools = await this.createRegistry(remote, this.options.results);
      if (generation !== this.selection) { await remote.close(); return; }
      this.tools = tools;
      this.adapter = new WikirimSourceAdapter({ serverUrl: source.serverId, scope: source,
        syncToken: () => this.options.connection.syncToken(source),
        readStored: async () => ({ documents: await this.options.sync.getDocuments(source), metadata: (await this.options.sync.getState(source)).metadata ?? {} }) });
    } catch (error) { await remote.close(); if (this.remote === remote) this.remote = null; throw error; }
  }
  private createRegistry(remote: McpConnection, results: ToolResults): Promise<ToolRegistry> {
    return wikirimTools({ remote, current: this.options.context, allowed: (context) => this.current(context) && this.options.connection.status === 'connected',
      approvals: this.approvals, reader: this.reader, results, comparison: this.options.comparison });
  }
  async clientRegistry(results: ToolResults): Promise<ToolRegistry> {
    if (!this.remote || !this.tools) throw new Error('자료 연결을 준비하세요.');
    return this.createRegistry(this.remote, results);
  }
  async ready(scope: ConversationScope): Promise<void> {
    this.options.connection.assertSource(scope.source);
    if (sourceKey(scope.source) !== (this.source && sourceKey(this.source))) throw new Error('현재 자료 범위가 아닙니다.');
    if (!this.tools) await this.prepare();
    const state = await this.options.sync.getState(scope.source);
    if (!state.available || state.pending || state.status === 'blocked' || this.syncing) throw new Error('동기화를 완료한 뒤 대화를 시작하세요.');
  }
  async synchronize(): Promise<void> {
    if (this.running || !this.source) throw new Error('동기화할 숲을 선택하세요.');
    this.options.connection.assertSource(this.source);
    if (!this.adapter) await this.prepare();
    const source = this.source;
    await this.options.connection.syncToken(source);
    await this.options.sync.resume(source);
    const timer = setInterval(this.options.changed, 400);
    this.running = this.options.sync.run(this.adapter!, source).then((state) => {
      this.options.notice(syncNotice(state));
    }).finally(() => { clearInterval(timer); this.running = null; this.options.changed(); });
    this.options.changed();
    await this.running;
  }
  pause(): void { if (this.source) this.options.sync.pause(this.source); }
  async stop(): Promise<void> {
    if (this.source) this.options.sync.stop(this.source);
    await this.running;
  }
  async closeRemote(): Promise<void> {
    this.selection++; this.approvals.clear();
    this.tools = null; this.adapter = null;
    const remote = this.remote; this.remote = null;
    await remote?.close();
  }
  async documents(): Promise<readonly SourceDocument[]> { return this.source ? this.options.sync.getDocuments(this.source) : []; }
  /** 출처는 모델 인수나 원격 필드 대신 현재 동기화 원본에서 얻는다. 최신 편집 원문을 여는 사용자 경로에는 적용하지 않는다. */
  async visibleHistory(scope: ConversationScope, messages: readonly Message[]) {
    if (!messages.some(m => m.evidence.length)) return messages;
    const docs = await this.documents();
    const { canonOnly } = wikirimMode(scope.modeId);
    return messages.filter(m => m.evidence.every(e =>
      docs.some(d => sameSource(e.source, d.source) && (!canonOnly || d.isEffectiveCanon))));
  }
  async toolSources(name: string, result: JsonValue, scope: ConversationScope, args?: unknown): Promise<ToolSources> {
    if (name === 'get_revision_history' || name === 'compare_revisions') {
      structured(result);
      const id = String(record(args).documentId);
      const doc = (await this.documents()).find(d => d.source.documentId === id);
      if (!doc) throw new Error('현재 위키의 문서 이력을 확인할 수 없습니다.');
      return { ...noSources, reads: [doc.source] };
    }
    // 원격 결과의 error 필드로 읽은 판 기록을 건너뛰지 못하게 로컬 읽기 결과만 본다.
    if ((name === 'read_document' || name === 'get_documents') && typeof record(result).error === 'string') return noSources;
    if (name === 'list_documents') return { ...noSources, listed: (record(result).documents as { documentId: string }[]).map((row) => row.documentId) };
    if (name === 'get_memories') {
      const reads = (await this.options.memory.getCurrent(scope)).flatMap((event) => event.sources);
      return { ...noSources, reads, evidence: await this.contextEvidence(scope, reads) };
    }
    const evidence = await this.citedEvidence(name, result, scope);
    return { ...noSources, evidence, reads: evidence.map((item) => item.source) };
  }
  private async citedEvidence(name: string, result: JsonValue, scope: ConversationScope): Promise<readonly Evidence[]> {
    const cite = await this.citation(scope);
    const groups = new Map([['search_passages', 'results'], ['get_document_graph', 'nodes'],
      ['get_writing_conventions', 'examples'], ['find_contradictions', 'rows']]);
    const field = groups.get(name);
    if (field || name === 'get_document_section') {
      const data = structured(result);
      const rows = field ? data[field] : [data];
      if (!Array.isArray(rows)) throw new Error('근거 목록을 확인할 수 없습니다.');
      return rows.map(item => {
        const row = record(item);
        return cite(row.documentId, row.revisionId, () => string(row.title, 1024),
          document => String(row.excerpt ?? row.opening ?? row.content ?? document.body).slice(0, firstExcerpt));
      });
    }
    if (name === 'search_world' || name === 'get_linked_documents') {
      return (record(result).results as Record<string, unknown>[]).map((row) => cite(row.documentId, row.revisionId, () => string(row.title, 1024), () => string(row.excerpt)));
    }
    if (name === 'get_documents') {
      return (record(result).documents as Record<string, unknown>[]).map(row =>
        cite(row.documentId, row.revisionId, () => string(row.title, 1024), document => pageText(document.body, 0, firstExcerpt).content));
    }
    if (name === 'read_document') {
      // 쪽마다 근거가 늘지 않게 발췌를 문서 첫머리로 고정한다.
      const row = record(result);
      return [cite(row.documentId, row.revisionId, () => string(row.title, 1024), (document) => pageText(document.body, 0, firstExcerpt).content)];
    }
    const view = readDocument(name, result);
    if (!view) return [];
    if (String(view.wikiId) !== scope.source.viewId || typeof view.content !== 'string') throw new Error('현재 자료의 원문 출처를 확인할 수 없습니다.');
    const content = view.content;
    return [cite(view.documentId, view.revisionId, () => string(view.title, 120), () => content.slice(0, 4000))];
  }
  private async citation(scope: ConversationScope) {
    const state = await this.options.sync.getState(scope.source);
    const documents = await this.options.sync.getDocuments(scope.source);
    const { canonOnly } = wikirimMode(scope.modeId);
    return (documentId: unknown, revisionId: unknown, title: () => string, excerpt: (document: SourceDocument) => string): Evidence => {
      const document = documents.find((item) => item.source.documentId === String(documentId) && item.source.revisionId === String(revisionId) && (!canonOnly || item.isEffectiveCanon));
      if (!state.available || state.pending || state.status === 'blocked' || state.lastSuccessAt === undefined || !document) throw new Error('현재 자료의 원문 출처를 확인할 수 없습니다.');
      const { citation, url } = documentProvenance(state.metadata ?? {}, document.source);
      return { source: document.source, title: title(), excerpt: `인용: ${citation}\n${excerpt(document)}`,
        syncedAt: new Date(state.lastSuccessAt).toISOString(), url: webLink(scope.source.serverId, url) };
    };
  }
  /** 이전 공식 기록을 재사용한 답변도 같은 출처에 의존한다. 표시용 발췌는 현재 원본에서 만든다. */
  async contextEvidence(scope: ConversationScope, sources: readonly SourceReference[]): Promise<readonly Evidence[]> {
    if (!sources.length) return [];
    const cite = await this.citation(scope);
    const documents = await this.options.sync.getDocuments(scope.source);
    return sources.map((source) => {
      const doc = documents.find((item) => sameSource(item.source, source));
      if (!doc) throw new Error('현재 자료의 원문 출처를 확인할 수 없습니다.');
      return cite(source.documentId, source.revisionId, () => doc.title, () => pageText(doc.body, 0, firstExcerpt).content);
    });
  }
  async selectMap(ids: readonly string[]): Promise<void> {
    if (!this.source || ids.length > 12 || new Set(ids).size !== ids.length) throw new Error('핵심 문서는 최대 12개까지 고르세요.');
    const docs = await this.documents();
    if (ids.some((id) => !docs.some((doc) => doc.source.documentId === id))) throw new Error('현재 자료에 없는 문서입니다.');
    this.options.preferences.data.maps[sourceKey(this.source)] = [...ids];
    await this.options.preferences.save();
  }
}
function readDocument(name: string, result: JsonValue): Record<string, unknown> | null {
  if (name === 'get_document_source') return structured(result);
  if (!['get_document_change', 'propose_document_change', 'propose_document_revert'].includes(name)) return null;
  const change = structured(result);
  if (change.documentId == null) return null;
  const before = record(change.before);
  return { wikiId: change.wikiId, documentId: change.documentId, revisionId: change.baseRevisionId, title: before.title, content: before.content };
}
function syncNotice(state: SyncState): string {
  if (state.status === 'complete') return `동기화 완료. ${state.processed}/${state.total}개 처리했습니다.`;
  if (state.status === 'blocked') return '자료 권한이나 연결이 만료됐습니다. 위키림에 다시 연결하세요.';
  if (state.status === 'retry') return '동기화 요청 한도에 도달했습니다. 재시도 가능 시각을 확인하세요.';
  if (state.status === 'paused' || state.status === 'stopped') return '동기화를 중단했습니다. 처리한 자료는 다음 실행에서 이어집니다.';
  if (state.status === 'idle') return '다음 동기화 가능 시각까지 기다려 주세요.';
  return '동기화를 완료하지 못했습니다. 다시 시도하세요.';
}
