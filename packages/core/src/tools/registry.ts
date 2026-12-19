import { Ajv, type ValidateFunction } from 'ajv';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { createHash, randomUUID } from 'node:crypto';
import type { AppMode } from '../contracts/app.js';
import type { JsonValue, OperationOptions } from '../contracts/common.js';
import type { ToolContext, ToolDefinition, ToolRegistry, UserApproval } from '../contracts/tools.js';

function contextKey(context: ToolContext): string {
  const { source, conversationId, branchId, modeId } = context.scope;
  return JSON.stringify([context.connectionId, source.serverId, source.accountId, source.rootId, source.viewId, conversationId, branchId, modeId]);
}

function inputHash(input: JsonValue): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

/** main의 실제 비교 화면 승인 사건에서만 발급한다. 도구 인수로 이 객체를 전달하지 않는다. */
export class ApprovalLedger {
  private readonly grants = new Map<string, { binding: string; expiresAt: number; approval: UserApproval }>();
  constructor(private readonly now: () => number = Date.now) {}

  issue(name: string, input: JsonValue, context: ToolContext, contentHash: string, baseRevisionId: string): UserApproval {
    if (context.actor !== 'user' || !contentHash || !baseRevisionId) throw new Error('승인 정보를 확인할 수 없습니다.');
    for (const [id, grant] of this.grants) if (grant.expiresAt <= this.now()) this.grants.delete(id);
    const approval = { approvalId: randomUUID(), contentHash, baseRevisionId };
    this.grants.set(approval.approvalId, { binding: this.binding(name, input, context), expiresAt: this.now() + 300_000, approval });
    return { ...approval };
  }

  private binding(name: string, input: JsonValue, context: ToolContext): string {
    return JSON.stringify([name, contextKey(context), inputHash(input)]);
  }

  consume(name: string, input: JsonValue, context: ToolContext, approval: UserApproval): boolean {
    const grant = this.grants.get(approval.approvalId);
    this.grants.delete(approval.approvalId);
    return !!grant && grant.expiresAt > this.now() && grant.binding === this.binding(name, input, context) &&
      grant.approval.contentHash === approval.contentHash && grant.approval.baseRevisionId === approval.baseRevisionId;
  }

  clear(): void { this.grants.clear(); }
}

export interface RegistryPolicy {
  readonly modes: readonly AppMode[];
  /** main의 현재 대화와 연결. 모드·세계관 전환 뒤 과거 context를 재사용할 수 없다. */
  readonly currentContext: () => ToolContext | null;
  readonly isAllowed: (name: string, context: ToolContext) => boolean;
  readonly approvals: ApprovalLedger;
  /** MCP annotation이 아닌 앱의 고정 정책으로 분류한다. */
  readonly documentChangeTools: readonly string[];
}

export function createToolRegistry(policy: RegistryPolicy): ToolRegistry {
  const ajv = new Ajv({ strict: true, allErrors: false, validateFormats: false });
  const ajv2020 = new Ajv2020({ strict: true, allErrors: false, validateFormats: false });
  const tools = new Map<string, { definition: ToolDefinition; validate: ValidateFunction }>();
  const modes = new Map(policy.modes.map((mode) => [mode.id, { ...mode }]));
  const changes = new Set(policy.documentChangeTools);

  function permitted(tool: ToolDefinition, context: ToolContext): boolean {
    const current = policy.currentContext();
    const mode = modes.get(context.scope.modeId);
    return !!current && contextKey(current) === contextKey(context) && !!mode &&
      tool.modes.includes(mode.id) && (!changes.has(tool.name) || mode.allowDocumentChanges) && policy.isAllowed(tool.name, context);
  }

  function resolve(name: string, input: JsonValue, context: ToolContext, actor: ToolContext['actor']) {
    const entry = tools.get(name);
    if (context.actor !== actor || !entry || !permitted(entry.definition, context) ||
      (actor === 'model' && (entry.definition.execution !== 'model' || entry.definition.approval !== 'none'))) {
      throw new Error('이 도구를 실행할 수 없습니다.');
    }
    if (!entry.validate(input)) throw new Error('도구 입력이 올바르지 않습니다.');
    return entry.definition;
  }

  async function execute(name: string, input: JsonValue, context: ToolContext, actor: ToolContext['actor'], approval?: UserApproval, options?: OperationOptions) {
    // 호출자가 실행 중 입력이나 context를 바꾸지 못하도록 스냅샷을 사용한다.
    const safeInput = structuredClone(input);
    const safeContext = structuredClone(context);
    const tool = resolve(name, safeInput, safeContext, actor);
    options?.signal?.throwIfAborted();
    if (tool.approval === 'required' && (!approval || !policy.approvals.consume(name, safeInput, safeContext, approval))) {
      throw new Error('현재 변경안에 대한 사용자 승인이 필요합니다.');
    }
    return tool.execute(safeInput, safeContext, options);
  }

  return {
    register(tool) {
      if (!/^[a-zA-Z][\w.-]{0,127}$/.test(tool.name) || tools.has(tool.name)) throw new Error('도구 이름이 중복되거나 잘못되었습니다.');
      if (!['model', 'user-only'].includes(tool.execution) || !['none', 'required'].includes(tool.approval)) throw new Error('도구 정책이 잘못되었습니다.');
      const definition = { ...tool, modes: [...tool.modes], inputSchema: structuredClone(tool.inputSchema) };
      const validator = definition.inputSchema.$schema === 'https://json-schema.org/draft/2020-12/schema' ? ajv2020 : ajv;
      tools.set(tool.name, { definition, validate: validator.compile(definition.inputSchema) });
    },
    listForModel(context) {
      if (context.actor !== 'model') return [];
      return [...tools.values()].filter(({ definition: tool }) => tool.execution === 'model' && tool.approval === 'none' && permitted(tool, context))
        .map(({ definition: tool }) => ({ name: tool.name, description: tool.description, inputSchema: structuredClone(tool.inputSchema) }));
    },
    executeModel: (name, input, context, options) => execute(name, input, context, 'model', undefined, options),
    executeUser: (name, input, context, approval, options) => execute(name, input, context, 'user', approval, options),
  };
}
