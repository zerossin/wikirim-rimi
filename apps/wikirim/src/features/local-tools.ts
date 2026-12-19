import type { LocalToolSession, SourceReference, ToolContext } from '@companion/core';
import { sameSource } from '../domain/projection.js';
import type { WorldFlow } from './world.js';
import { ToolResults } from './results.js';

/** 외부 AI의 기록을 지울 수 없으므로 읽은 판이 회수되면 이 세션을 폐쇄한다. */
export async function worldToolSession(world: WorldFlow, context: ToolContext): Promise<LocalToolSession> {
  await world.ready(context.scope);
  const results = new ToolResults(); const registry = await world.clientRegistry(results);
  const reads: SourceReference[] = []; const listed = new Set<string>();
  let recalled = false;
  const ready = async () => {
    if (!world.current(context)) recalled = true;
    await world.ready(context.scope);
    const documents = await world.documents();
    if (reads.some((source) => !documents.some((doc) => sameSource(doc.source, source))) ||
        [...listed].some((id) => !documents.some((doc) => doc.source.documentId === id))) recalled = true;
    if (recalled) { results.clear(); throw new Error('자료가 회수되거나 범위가 바뀌었습니다. 새 AI 대화와 MCP 연결이 필요합니다.'); }
  };
  return { list: async () => { await ready(); return registry.listForModel(context); },
    call: async (name, args, options) => {
      await ready(); options.signal?.throwIfAborted();
      const value = await registry.executeModel(name, args, context, options);
      await ready(); options.signal?.throwIfAborted();
      const sources = await world.toolSources(name, value, context.scope, args);
      for (const source of sources.reads) if (!reads.some((old) => sameSource(old, source))) reads.push(source);
      for (const id of sources.listed) listed.add(id);
      await ready(); options.signal?.throwIfAborted();
      return results.page(value);
    } };
}
