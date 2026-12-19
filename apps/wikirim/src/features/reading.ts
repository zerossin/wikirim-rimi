import type { ConversationScope, Evidence, JsonObject, JsonValue, MemoryStore, OperationOptions, RetrievalService, SourceDocument, SyncEngine, ToolDefinition } from '@companion/core';
import { documentProvenance } from '../domain/context.js';
import { wikirimMode } from '../prompts/world.js';
import { sameSource } from '../domain/projection.js';
import { record } from './contracts.js';
import { pageSize, pageText, type ToolResults } from './results.js';

const pageRows = 100;
const missing = { error: '현재 자료에 없는 문서입니다. 검색이나 목록으로 다시 찾으세요.' };

/** limit보다 하나 더 받은 행을 쪽 크기 안에서 끊는다. 큰 한 행은 ToolResults가 다시 나눈다. */
function sizedPage<T>(rows: readonly T[], offset: number, limit: number) {
  const items: T[] = [];
  let size = 0;
  for (const row of rows.slice(0, limit)) {
    size += JSON.stringify(row).length;
    if (items.length && size > pageSize) break;
    items.push(row);
  }
  return { items, nextOffset: items.length < rows.length ? offset + items.length : null };
}

type Paging = { readonly offset?: number; readonly limit?: number };

/** 모델과 다른 AI 앱에 내주는 읽기 도구의 실체. 동기화 원본만 읽고 화면이나 Electron에 기대지 않는다. */
export class WorldReader {
  constructor(private readonly options: { sync: Pick<SyncEngine, 'getState' | 'getDocuments'>; retrieval: RetrievalService; memory: Pick<MemoryStore, 'getCurrent'> }) {}

  private async world(scope: ConversationScope) {
    const state = await this.options.sync.getState(scope.source);
    if (!state.available || state.pending || state.status === 'blocked' || state.status === 'running' || state.lastSuccessAt === undefined) throw new Error('현재 자료를 사용할 수 없습니다. 앱에서 동기화를 완료한 뒤 다시 연결하세요.');
    const { canonOnly } = wikirimMode(scope.modeId);
    const documents = (await this.options.sync.getDocuments(scope.source)).filter((doc) => !canonOnly || doc.isEffectiveCanon);
    return { metadata: state.metadata ?? {}, documents, canonOnly, syncedAt: new Date(state.lastSuccessAt).toISOString() };
  }

  private rows(found: readonly Evidence[], documents: readonly SourceDocument[], metadata: JsonObject) {
    return found.map(({ source, title, excerpt }) => ({ documentId: source.documentId, revisionId: source.revisionId, title,
      canon: documents.some((doc) => doc.source.documentId === source.documentId && doc.isEffectiveCanon), ...documentProvenance(metadata, source), excerpt }));
  }

  async search(scope: ConversationScope, input: Paging & { readonly query: string }, options?: OperationOptions): Promise<JsonValue> {
    const { metadata, documents, canonOnly, syncedAt } = await this.world(scope);
    const offset = input.offset ?? 0;
    const limit = input.limit ?? pageRows;
    const found = await this.options.retrieval.search({ scope, text: input.query, canonOnly, offset, limit: limit + 1 }, options);
    const page = sizedPage(this.rows(found, documents, metadata), offset, limit);
    return { results: page.items, offset, nextOffset: page.nextOffset, syncedAt };
  }

  async list(scope: ConversationScope, input: Paging): Promise<JsonValue> {
    const { documents, syncedAt } = await this.world(scope);
    const offset = input.offset ?? 0;
    const limit = input.limit ?? documents.length;
    const page = sizedPage(documents.slice(offset, offset + limit + 1).map((doc) => ({ documentId: doc.source.documentId, revisionId: doc.source.revisionId,
      title: doc.title, aliases: [...doc.aliases], canon: doc.isEffectiveCanon })), offset, limit);
    return { documents: page.items, offset, nextOffset: page.nextOffset, totalCount: documents.length, syncedAt };
  }

  async read(scope: ConversationScope, input: Paging & { readonly documentId: string }): Promise<JsonValue> {
    const { metadata, documents, syncedAt } = await this.world(scope);
    const doc = documents.find((item) => item.source.documentId === input.documentId);
    if (!doc) return { ...missing, syncedAt };
    return { documentId: doc.source.documentId, revisionId: doc.source.revisionId, title: doc.title, aliases: [...doc.aliases], canon: doc.isEffectiveCanon,
      ...documentProvenance(metadata, doc.source), ...pageText(doc.body, input.offset ?? 0, input.limit), syncedAt };
  }

  async batch(scope: ConversationScope, input: { documentIds: readonly string[]; limit?: number }): Promise<JsonValue> {
    const { metadata, documents, syncedAt } = await this.world(scope);
    const selected = [...new Set(input.documentIds)].map(id => documents.find(doc => doc.source.documentId === id));
    if (selected.some(doc => !doc)) return { ...missing, syncedAt };
    return { documents: selected.flatMap(doc => doc ? [{ documentId: doc.source.documentId, revisionId: doc.source.revisionId,
      title: doc.title, canon: doc.isEffectiveCanon, ...documentProvenance(metadata, doc.source),
      ...pageText(doc.body, 0, input.limit ?? 2000) }] : []), syncedAt };
  }

  async links(scope: ConversationScope, input: Paging & { readonly documentId: string }, options?: OperationOptions): Promise<JsonValue> {
    const { metadata, documents, canonOnly, syncedAt } = await this.world(scope);
    const doc = documents.find((item) => item.source.documentId === input.documentId);
    if (!doc) return { ...missing, syncedAt };
    const offset = input.offset ?? 0;
    const limit = input.limit ?? pageRows;
    const found = await this.options.retrieval.followLinks(doc.source, { scope, text: '', canonOnly, offset, limit: limit + 1 }, options);
    const page = sizedPage(this.rows(found, documents, metadata), offset, limit);
    return { results: page.items, offset, nextOffset: page.nextOffset, syncedAt };
  }

  async memories(scope: ConversationScope, input: Paging): Promise<JsonValue> {
    const { documents, syncedAt } = await this.world(scope);
    const events = (await this.options.memory.getCurrent(scope)).filter((event) => event.sources.every((source) => documents.some((doc) => sameSource(doc.source, source))));
    const offset = input.offset ?? 0;
    const limit = input.limit ?? events.length;
    const page = sizedPage(events.slice(offset, offset + limit + 1).map(({ id, kind, status, text, origin }) => ({ id, kind, status, text, ...(origin ? { origin } : {}) })), offset, limit);
    return { memories: page.items, offset, nextOffset: page.nextOffset, syncedAt };
  }
}

const offset = { type: 'integer', minimum: 0 };
const limit = { type: 'integer', minimum: 1 };
const documentId = { type: 'string', minLength: 1, maxLength: 128 };
const schema = (properties: JsonObject, required: readonly string[] = []): JsonObject => ({ type: 'object', properties, required: [...required], additionalProperties: false });

export function readingTools(reader: WorldReader, results: ToolResults): readonly ToolDefinition[] {
  const tool = (name: string, description: string, inputSchema: JsonObject, run: (input: never, scope: ConversationScope, options?: OperationOptions) => Promise<JsonValue> | JsonValue): ToolDefinition => ({
    name, description, inputSchema, modes: ['normal', 'play'], execution: 'model', approval: 'none',
    execute: async (input, context, options) => run(record(input) as never, context.scope, options),
  });
  return [
    tool('search_world', '현재 세계관의 동기화 자료에서 제목, 별칭, 본문을 검색해 발췌와 출처를 돌려줍니다. 설정놀이는 정사만 검색합니다. nextOffset이 있으면 offset으로 다음 쪽을 읽습니다.',
      schema({ query: { type: 'string', minLength: 1, maxLength: 200 }, offset, limit }, ['query']),
      (input: Parameters<WorldReader['search']>[1], scope, options) => reader.search(scope, input, options)),
    tool('list_documents', '현재 세계관에서 읽을 수 있는 문서 목록을 돌려줍니다. nextOffset이 있으면 offset으로 다음 쪽을 읽습니다.',
      schema({ offset, limit }), (input: Paging, scope) => reader.list(scope, input)),
    tool('read_document', '문서 원문을 읽습니다. offset과 limit은 글자 단위입니다. nextOffset이 있으면 offset으로 이어 읽어 문서 끝까지 볼 수 있습니다.',
      schema({ documentId, offset, limit }, ['documentId']), (input: Parameters<WorldReader['read']>[1], scope) => reader.read(scope, input)),
    tool('get_documents', '현재 동기화 범위에서 최대 8개 문서의 첫 부분과 출처를 읽습니다. nextOffset부터 read_document로 이어 읽습니다.',
      schema({ documentIds: { type: 'array', items: documentId, minItems: 1, maxItems: 8 }, limit: { ...limit, maximum: 8000 } }, ['documentIds']),
      (input: Parameters<WorldReader['batch']>[1], scope) => reader.batch(scope, input)),
    tool('get_linked_documents', '문서에서 바로 연결된 문서를 발췌와 출처로 돌려줍니다. 더 먼 연결은 결과 문서로 다시 호출합니다.',
      schema({ documentId, offset, limit }, ['documentId']), (input: Parameters<WorldReader['links']>[1], scope, options) => reader.links(scope, input, options)),
    tool('get_memories', '현재 대화의 기억을 돌려줍니다.', schema({ offset, limit }), (input: Paging, scope) => reader.memories(scope, input)),
    tool('read_tool_result', '도구 결과가 커서 resultId로 나뉘어 왔을 때 나머지를 읽습니다. offset과 limit은 글자 단위입니다.',
      schema({ resultId: { type: 'string', minLength: 1, maxLength: 128 }, offset, limit }, ['resultId']),
      (input: Paging & { readonly resultId: string }) => results.read(input.resultId, input.offset ?? 0, input.limit)),
  ];
}
