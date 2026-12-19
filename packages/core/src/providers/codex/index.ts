import { join } from 'node:path';
import type { JsonObject, OperationOptions } from '../../contracts/common.js';
import type { AiProvider } from '../../contracts/provider.js';
import { Conversations } from './conversations.js';
import { CodexProvider } from './provider.js';
import { openRuntime, type RuntimeOptions } from './runtime.js';

export type CodexProviderOptions = RuntimeOptions;
export interface ManagedCodexProvider extends AiProvider {
  getRateLimits(options?: OperationOptions): Promise<JsonObject>;
  onRateLimits(listener: (limits: JsonObject) => void): () => void;
  close(): Promise<void>;
}

/** Electron main에서만 만든다. 토큰, 임의 실행 인자와 외부 제공자 설정은 받지 않는다. */
export async function createCodexProvider(options: CodexProviderOptions): Promise<ManagedCodexProvider> {
  const { rpc, workspace } = await openRuntime(options);
  return new CodexProvider(rpc, workspace, new Conversations(join(options.dataDirectory, 'conversations')), options.loginTimeoutMs, 'openai', options.turnIdleTimeoutMs);
}
