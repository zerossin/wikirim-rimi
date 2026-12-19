import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { JsonObject, JsonValue, OperationOptions, SourceScope } from '../contracts/common.js';
import type { ToolContext, ToolDefinition } from '../contracts/tools.js';
import { secureEndpoint } from '../auth/oauth.js';

export interface McpToolPolicy {
  readonly optional?: boolean;
  readonly name: string;
  readonly modes: readonly string[];
  readonly execution: ToolDefinition['execution'];
  readonly approval: ToolDefinition['approval'];
  readonly requiredScopes: readonly string[];
  /** 위키 등 대상 식별자는 앱 어댑터가 현재 main 문맥에서 결속한다. */
  readonly bindInput: (input: JsonObject, context: ToolContext) => JsonObject;
}

export interface McpConnectionConfig {
  readonly endpoint: string;
  readonly connectionId: string;
  readonly source: SourceScope;
  readonly accessToken: (scopes: readonly string[]) => Promise<string>;
  readonly isCurrent: (context: ToolContext) => boolean;
  readonly onUnauthorized: () => Promise<void>;
  readonly fetch?: typeof fetch;
}

function sameSource(left: SourceScope, right: SourceScope): boolean {
  return left.serverId === right.serverId && left.accountId === right.accountId && left.rootId === right.rootId && left.viewId === right.viewId;
}

function requestOptions(options?: OperationOptions) {
  return { timeout: 30_000, ...(options?.signal ? { signal: options.signal } : {}) };
}

function trackCursor(cursor: string | undefined, seen: Set<string>): void {
  if (!cursor) return;
  if (seen.has(cursor) || seen.size >= 256) throw new Error('도구 목록이 반복되거나 너무 많습니다.');
  seen.add(cursor);
}

interface RequestScope {
  readonly context: ToolContext;
  readonly scopes: readonly string[];
}

interface RequestLifetime {
  readonly signal: AbortSignal;
  readonly scope?: RequestScope;
}

/** main 전용 Streamable HTTP 연결. 서버 annotation으로 실행 권한을 올리지 않는다. */
export class McpConnection {
  private readonly client = new Client({ name: 'companion', version: '0.0.0' }, { capabilities: {} });
  private readonly transport: StreamableHTTPClientTransport;
  private connected = false;
  private closed = false;
  private readonly config: McpConnectionConfig;
  private readonly requests = new AsyncLocalStorage<RequestLifetime>();

  constructor(config: McpConnectionConfig) {
    const endpoint = secureEndpoint(config.endpoint);
    this.config = { ...config, source: { ...config.source } };
    const request = config.fetch ?? fetch;
    this.transport = new StreamableHTTPClientTransport(endpoint, {
      fetch: async (url, init) => {
        if (new URL(String(url)).href !== endpoint.href || this.closed) throw new Error('연결 범위를 벗어났습니다.');
        // 지역 참조는 호출 종료 후에도 유지된다. SDK의 응답 정리가 늦은 send를 살릴 수 없다.
        const lifetime = init?.method === 'POST' ? this.requests.getStore() : undefined;
        const signals = [init?.signal, lifetime?.signal].filter((signal): signal is AbortSignal => !!signal);
        const signal = AbortSignal.any(signals);
        this.checkRequest(signal, lifetime?.scope);
        const token = await config.accessToken(lifetime?.scope?.scopes ?? []);
        this.checkRequest(signal, lifetime?.scope);
        const headers = new Headers(init?.headers);
        headers.set('Authorization', `Bearer ${token}`);
        const response = await request(url, { ...init, headers, signal, redirect: 'error' });
        if (response.status === 401) await config.onUnauthorized();
        return response;
      },
    });
  }

  async connect(options?: OperationOptions): Promise<void> {
    if (this.closed || this.connected) throw new Error('연결을 새로 시작해 주세요.');
    try {
      await this.runRequest((request) => this.client.connect(this.transport, request), options);
      this.connected = true;
    } catch { throw new Error('도구 서버에 연결할 수 없습니다.'); }
  }

  private allowed(context: ToolContext): void {
    if (!this.connected || this.closed || context.connectionId !== this.config.connectionId ||
      !sameSource(context.scope.source, this.config.source) || !this.config.isCurrent(context)) throw new Error('현재 연결에서 실행할 수 없습니다.');
  }

  private checkRequest(signal: AbortSignal, scope?: RequestScope): void {
    signal.throwIfAborted();
    if (this.closed) throw new Error('연결이 해제되었습니다.');
    if (scope) this.allowed(scope.context);
  }

  private runRequest<T>(operation: (options: ReturnType<typeof requestOptions>) => Promise<T>, options?: OperationOptions, scope?: RequestScope): Promise<T> {
    const controller = new AbortController();
    const signal = options?.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    const lifetime = { signal, ...(scope ? { scope } : {}) };
    return this.requests.run(lifetime, async () => {
      try {
        signal.throwIfAborted();
        // 내부 종료 신호는 HTTP에만 적용한다. 성공 후 SDK 취소 알림을 만들지 않는다.
        return await operation(requestOptions(options));
      } finally { controller.abort(); }
    });
  }

  async tools(policies: readonly McpToolPolicy[], options?: OperationOptions): Promise<readonly ToolDefinition[]> {
    if (!this.connected || this.closed) throw new Error('먼저 도구 서버에 연결해 주세요.');
    const catalog = await this.catalog(options);
    return policies.filter(policy => !policy.optional || catalog.has(policy.name))
      .map((policy) => this.definition(policy, catalog.get(policy.name)));
  }

  private async catalog(options?: OperationOptions) {
    const catalog = new Map<string, { name: string; description?: string; inputSchema: JsonObject }>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.runRequest((request) => this.client.listTools(cursor ? { cursor } : {}, request), options);
      for (const tool of page.tools) {
        if (catalog.has(tool.name) || catalog.size >= 256) throw new Error('도구 목록이 잘못되었습니다.');
        catalog.set(tool.name, { name: tool.name, ...(tool.description ? { description: tool.description } : {}), inputSchema: tool.inputSchema as JsonObject });
      }
      cursor = page.nextCursor;
      trackCursor(cursor, cursors);
    } while (cursor);
    return catalog;
  }

  private definition(policy: McpToolPolicy, remote?: { name: string; description?: string; inputSchema: JsonObject }): ToolDefinition {
    if (!remote) throw new Error('필수 도구를 찾을 수 없습니다.');
    const fixed = { ...policy, modes: [...policy.modes], requiredScopes: [...policy.requiredScopes] };
    return {
      name: remote.name, description: remote.description ?? remote.name, inputSchema: structuredClone(remote.inputSchema),
      modes: fixed.modes, execution: fixed.execution, approval: fixed.approval,
      execute: async (input: JsonValue, context: ToolContext, callOptions?: OperationOptions): Promise<JsonValue> => {
        this.allowed(context);
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('도구 입력이 올바르지 않습니다.');
        const call = { context: structuredClone(context), scopes: fixed.requiredScopes };
        try {
          const bound = fixed.bindInput(structuredClone(input) as JsonObject, call.context);
          const result = await this.runRequest((request) => this.client.callTool({ name: fixed.name, arguments: bound }, undefined, request), callOptions, call);
          this.allowed(call.context);
          // 비밀과 승인은 전송 헤더·별도 사용자 경로에만 있으며 도구 인수에 주입하지 않는다.
          return JSON.parse(JSON.stringify(result)) as JsonValue;
        } catch { throw new Error('도구 실행 결과를 확인할 수 없습니다. 변경 상태를 확인해 주세요.'); }
      },
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.connected = false;
    await this.client.close();
  }
}
