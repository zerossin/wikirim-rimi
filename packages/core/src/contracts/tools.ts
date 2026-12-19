import type { ConversationScope, JsonObject, JsonValue, OperationOptions } from './common.js';
import type { ProviderTool } from './provider.js';

/** main이 현재 연결과 모드에서 만든다. 모델의 인수를 권한으로 쓰지 않는다. */
export interface ToolContext {
  readonly scope: ConversationScope;
  readonly connectionId: string;
  readonly actor: 'model' | 'user';
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
  readonly modes: readonly string[];
  readonly execution: 'model' | 'user-only';
  readonly approval: 'none' | 'required';
  execute(input: JsonValue, context: ToolContext, options?: OperationOptions): Promise<JsonValue>;
}

/** 승인 값은 모델용 도구 인수와 분리하고 main에서만 검증·발급한다. */
export interface UserApproval {
  readonly approvalId: string;
  readonly contentHash: string;
  readonly baseRevisionId: string;
}

export interface ToolRegistry {
  register(tool: ToolDefinition): void;
  listForModel(context: ToolContext): readonly ProviderTool[];
  executeModel(name: string, input: JsonValue, context: ToolContext, options?: OperationOptions): Promise<JsonValue>;
  executeUser(name: string, input: JsonValue, context: ToolContext, approval?: UserApproval, options?: OperationOptions): Promise<JsonValue>;
}
