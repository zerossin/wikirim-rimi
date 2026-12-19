import { randomUUID } from 'node:crypto';
import { ApprovalLedger, createToolRegistry } from '@companion/core';
import type { JsonObject, McpConnection, McpToolPolicy, OperationOptions, ToolContext, ToolDefinition, ToolRegistry } from '@companion/core';
import { wikirimModes } from '../prompts/world.js';
import { record, structured } from './contracts.js';
import { readingTools, type WorldReader } from './reading.js';
import type { ToolResults } from './results.js';

const changeTools = ['propose_document_change', 'propose_document_revert', 'apply_document_change'];
const inspections = ['list_templates', 'validate_references', 'preview_document', 'search_passages', 'get_document_section',
  'get_document_graph', 'get_writing_conventions', 'find_contradictions', 'get_revision_history', 'compare_revisions'];
const remoteNames = ['get_syntax_guide', 'validate_document_syntax', 'get_document_source',
  'propose_document_change', 'get_document_change', 'propose_document_revert', 'apply_document_change'];

function policy(name: string): McpToolPolicy {
  const apply = name === 'apply_document_change';
  const inspect = inspections.includes(name);
  return { name, optional: inspect || apply, modes: ['normal'], execution: apply ? 'user-only' : 'model', approval: apply ? 'required' : 'none',
    requiredScopes: [apply ? 'wiki:apply' : inspect || name.includes('syntax') ? 'wiki:read' : 'wiki:propose'],
    bindInput: (input, context) => inspect || name === 'get_document_source' || name === 'propose_document_change'
      ? { ...input, wikiId: Number(context.scope.source.viewId) } : input };
}

export async function wikirimTools(options: {
  remote: McpConnection; current: () => ToolContext | null; allowed: (context: ToolContext) => boolean;
  approvals: ApprovalLedger; reader: WorldReader; results: ToolResults;
  comparison: (value: Record<string, unknown>, context: ToolContext) => Promise<void>;
}): Promise<ToolRegistry> {
  const registry = createToolRegistry({ modes: wikirimModes, currentContext: options.current, approvals: options.approvals,
    isAllowed: (_name, context) => options.allowed(context), documentChangeTools: changeTools });
  for (const tool of readingTools(options.reader, options.results)) registry.register(tool);
  const definitions = await options.remote.tools([...remoteNames, ...inspections].map(policy));
  const byName = new Map(definitions.map((tool) => [tool.name, tool]));
  for (const definition of definitions) {
    registry.register({ ...definition, execute: async (input, context, callOptions) => {
      const args = record(input);
      if (definition.name === 'propose_document_change') await validateProposal(byName, args, context, callOptions);
      if (definition.name === 'propose_document_revert') {
        const old = structured(await byName.get('get_document_change')!.execute({ changeId: args.changeId as string }, context, callOptions));
        assertWiki(old, context);
      }
      const result = await definition.execute(input, context, callOptions);
      if (['propose_document_change', 'get_document_change', 'propose_document_revert'].includes(definition.name)) {
        const view = structured(result);
        assertWiki(view, context);
        if (definition.name !== 'get_document_change') await options.comparison(view, context);
      }
      return result;
    } });
  }
  return registry;
}
function assertWiki(view: Record<string, unknown>, context: ToolContext): void {
  if (String(view.wikiId) !== context.scope.source.viewId) throw new Error('현재 조회 위키의 변경안이 아닙니다.');
}
async function validateProposal(tools: ReadonlyMap<string, ToolDefinition>, input: Record<string, unknown>, context: ToolContext, options?: OperationOptions): Promise<void> {
  structured(await tools.get('get_syntax_guide')!.execute({ topic: 'overview' }, context, options));
  const checked = structured(await tools.get('validate_document_syntax')!.execute({ source: input.content as string, syntaxVersion: input.syntaxVersion as number }, context, options));
  if (checked.valid !== true) throw new Error('문법 오류를 수정한 뒤 변경안을 만드세요.');
  if (input.kind !== 'UPDATE') return;
  const current = structured(await tools.get('get_document_source')!.execute({ documentId: input.documentId as number }, context, options));
  if (current.revisionId !== input.baseRevisionId) throw new Error('기준 판이 바뀌었습니다. 최신 원문으로 다시 작성하세요.');
}

export function proposalInput(draft: { documentId: string | null; baseRevisionId: string | null; title: string; body: string; syntaxVersion: number }, wikiId: string): JsonObject {
  const common = { wikiId: Number(wikiId), requestId: randomUUID(), title: draft.title, content: draft.body, syntaxVersion: draft.syntaxVersion };
  return draft.documentId ? { ...common, kind: 'UPDATE', documentId: Number(draft.documentId), baseRevisionId: Number(draft.baseRevisionId) }
    : { ...common, kind: 'CREATE' };
}
