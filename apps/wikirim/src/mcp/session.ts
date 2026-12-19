import { ApprovalLedger, createToolRegistry, openLocalToolStore } from '@companion/core';
import type { ConversationScope, JsonValue, LocalToolSession, SourceReference } from '@companion/core';
import { sameSource } from '../domain/projection.js';
import { record, sourceKey } from '../features/contracts.js';
import { readingTools, WorldReader } from '../features/reading.js';
import { ToolResults } from '../features/results.js';
import { wikirimModes } from '../prompts/world.js';

/** 서버 전송과 분리한 범위·회수 경계. 읽기의 실체는 내장 AI와 같다. */
export function localWorldSession(store: ReturnType<typeof openLocalToolStore>, scope: ConversationScope): LocalToolSession {
  const context = { scope, actor: 'model' as const, connectionId: 'local-mcp' };
  const results = new ToolResults(); const reads: SourceReference[] = [];
  const reader = new WorldReader(store);
  const registry = createToolRegistry({ modes: wikirimModes, currentContext: () => context, isAllowed: () => true,
    approvals: new ApprovalLedger(), documentChangeTools: [] });
  for (const tool of readingTools(reader, results)) registry.register(tool);
  const schema = { type: 'object', properties: {}, additionalProperties: false };
  registry.register({ name: 'list_worlds', description: '다른 세계관을 찾을 때 이 기기에 동기화한 범위와 마지막 동기화 시각을 조회합니다. 다른 범위는 --world와 --view로 새 연결을 시작하세요.',
    inputSchema: schema, modes: ['normal', 'play'], execution: 'model', approval: 'none', execute: async () => ({ worlds: store.worlds()
      .filter(({ source }) => source.serverId === scope.source.serverId && source.accountId === scope.source.accountId)
      .map(({ source, state }) => ({ rootId: source.rootId, viewId: source.viewId, available: !!state.available && !state.pending && state.status !== 'blocked' && state.status !== 'running',
        syncedAt: state.lastSuccessAt === undefined ? null : new Date(state.lastSuccessAt).toISOString() })) }) });
  registry.register({ name: 'remember', description: '대화에서 남길 설정이나 질문이 있을 때 미결 기억으로 기록합니다. 출처는 외부 MCP이며 확정 기억이나 정사로 승격하지 않습니다.',
    inputSchema: { ...schema, properties: { text: { type: 'string', minLength: 1, maxLength: 4000 } }, required: ['text'] },
    modes: ['normal', 'play'], execution: 'model', approval: 'none',
    execute: async (input) => store.remember(scope, record(input).text as string, reads) });
  let recalled = false;
  const ready = async () => {
    const state = await store.sync.getState(scope.source);
    if ((!state.available || state.status === 'blocked') && reads.length) { recalled = true; results.clear(); }
    if (recalled) throw new Error('읽은 자료가 회수되거나 제외됐습니다. 새 AI 대화와 MCP 연결을 시작하세요.');
    if (!state.available || state.pending || state.status === 'blocked' || state.status === 'running' || state.lastSuccessAt === undefined) throw new Error('현재 자료를 사용할 수 없습니다. 앱에서 동기화를 완료한 뒤 다시 연결하세요.');
    const documents = (await store.sync.getDocuments(scope.source)).filter((doc) => scope.modeId !== 'play' || doc.isEffectiveCanon);
    if (reads.some((source) => !documents.some((doc) => sameSource(doc.source, source)))) recalled = true;
    if (recalled) { results.clear(); throw new Error('읽은 자료가 회수되거나 제외됐습니다. 새 AI 대화와 MCP 연결을 시작하세요.'); }
    return { documents, syncedAt: new Date(state.lastSuccessAt).toISOString() };
  };
  return {
    list: () => store.snapshot(async () => { await ready(); return registry.listForModel(context); }),
    call: (name, input, options) => store.snapshot(async () => {
      const { documents, syncedAt } = await ready(); options.signal?.throwIfAborted();
      const value = await registry.executeModel(name, input, context, options);
      const row = record(value); const cited = [...(Array.isArray(row.results) ? row.results : []), ...(Array.isArray(row.documents) ? row.documents : [])];
      if (name === 'read_document' && !row.error) cited.push(row);
      const memoryIds = new Set((Array.isArray(row.memories) ? row.memories : []).map((item) => record(item).id));
      const sources = name === 'get_memories' ? (await store.memory.getCurrent(scope)).filter((event) => memoryIds.has(event.id)).flatMap((event) => event.sources) : cited.flatMap((item) => {
        const id = record(item).documentId;
        return documents.filter((doc) => doc.source.documentId === id).map((doc) => doc.source);
      });
      for (const source of sources) if (sourceKey(source.scope) === sourceKey(scope.source) && !reads.some((old) => sameSource(old, source))) reads.push(source);
      options.signal?.throwIfAborted();
      return { ...record(results.page(value)), syncedAt } as JsonValue;
    }, name === 'remember'),
  };
}
