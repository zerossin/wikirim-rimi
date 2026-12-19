import type { AiModel, AiPromptAnswer, AiProvider, AuthState, LoginChallenge, ProviderConversation, ProviderTool } from '../../contracts/provider.js';
import type { JsonObject, JsonValue, OperationOptions } from '../../contracts/common.js';
import { CodexAuth } from './auth.js';
import { Conversations, validateTools, type ConversationRecord } from './conversations.js';
import { aborted, CodexError } from './protocol.js';
import type { CodexRpc, RpcMessage } from './rpc.js';
import { Turns } from './turns.js';

export class CodexProvider implements AiProvider {
  readonly id = 'chatgpt';
  private readonly auth: CodexAuth;
  private readonly turns: Turns;
  private readonly records = new Map<string, ConversationRecord>();
  private readonly rateListeners = new Set<(limits: JsonObject) => void>();

  constructor(private readonly rpc: CodexRpc, private readonly workspace: string,
    private readonly conversations: Conversations, loginTimeout?: number, private readonly modelProvider = 'openai', turnIdleTimeout?: number) {
    this.auth = new CodexAuth(rpc, loginTimeout);
    this.turns = new Turns(rpc, { isOwn: id => this.records.has(id), ...(turnIdleTimeout === undefined ? {} : { idleTimeoutMs: turnIdleTimeout }) });
    rpc.onMessage = message => this.handle(message);
    rpc.onFailure = error => { this.auth.failed(error); this.turns.fail(error); };
    rpc.onActivity = threadId => this.turns.touch(threadId);
  }

  getAuthState(): Promise<AuthState> { return this.auth.get(); }
  login(method: LoginChallenge['method'], options?: OperationOptions): Promise<LoginChallenge> { return this.auth.login(method, options); }
  cancelLogin(loginId: string): Promise<void> { return this.auth.cancel(loginId); }
  logout(): Promise<void> { return this.auth.logout(); }
  onAuthState(listener: (state: AuthState) => void): () => void { return this.auth.onState(listener); }

  async listModels(options?: OperationOptions): Promise<readonly AiModel[]> {
    const models: AiModel[] = [];
    const cursors = new Set<string>();
    let cursor: string | null | undefined;
    do {
      aborted(options?.signal);
      const page = await this.rpc.request<{ data: { id: string; model: string; displayName: string; hidden: boolean; defaultReasoningEffort: string; supportedReasoningEfforts: { reasoningEffort: string }[] }[]; nextCursor?: string | null }>('model/list',
        { ...(cursor ? { cursor } : {}), includeHidden: false });
      aborted(options?.signal);
      models.push(...page.data.filter(model => !model.hidden).map(model => ({ id: model.model, name: model.displayName,
        efforts: model.supportedReasoningEfforts.map(option => option.reasoningEffort), defaultEffort: model.defaultReasoningEffort })));
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) throw new CodexError('model-pagination', '모델 목록의 다음 페이지가 반복됩니다.');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return models;
  }

  private settings(record: Omit<ConversationRecord, 'id'>): JsonObject {
    return { cwd: this.workspace, model: record.modelId, modelProvider: this.modelProvider,
      developerInstructions: record.instructions, approvalPolicy: 'on-request', sandbox: 'read-only' };
  }

  async startConversation(input: { readonly modelId: string; readonly instructions: string; readonly tools: readonly ProviderTool[] }, options?: OperationOptions): Promise<ProviderConversation> {
    aborted(options?.signal);
    validateTools(input.tools);
    const saved = structuredClone(input);
    const result = await this.rpc.request<{ thread: { id: string } }>('thread/start', {
      ...this.settings(saved),
      dynamicTools: saved.tools.map(tool => ({ type: 'function', name: tool.name, description: tool.description, inputSchema: tool.inputSchema })),
    });
    const record = { ...saved, id: result.thread.id };
    await this.conversations.save(record);
    aborted(options?.signal);
    this.records.set(record.id, record);
    return { id: record.id };
  }

  async resumeConversation(id: string, options?: OperationOptions): Promise<ProviderConversation> {
    aborted(options?.signal);
    if (this.turns.hasActive(id)) throw new CodexError('turn-active', '응답 중인 대화를 다시 열 수 없습니다.');
    const record = await this.conversations.load(id);
    // 재개 응답보다 먼저 올 수 있는 앱 밖 차례도 이 대화의 것으로 알아본다.
    this.records.set(id, record);
    try {
      const result = await this.rpc.request<{ thread: { id: string } }>('thread/resume', { ...this.settings(record), threadId: id, excludeTurns: true });
      if (result.thread.id !== id) throw new CodexError('conversation-id', '재개한 대화 식별자가 다릅니다.');
      aborted(options?.signal);
    } catch (error) { this.records.delete(id); throw error; }
    return { id };
  }

  async deleteConversation(id: string, options?: OperationOptions): Promise<void> {
    aborted(options?.signal);
    if (this.turns.hasActive(id)) throw new CodexError('turn-active', '응답 중인 대화를 지울 수 없습니다.');
    await this.rpc.request('thread/delete', { threadId: id });
    await this.conversations.remove(id);
    this.records.delete(id);
    this.turns.forget(id);
  }

  respond(input: { readonly conversationId: string; readonly text: string; readonly modelId?: string; readonly effort?: string }, options?: OperationOptions) {
    const record = this.records.get(input.conversationId);
    if (!record) throw new CodexError('unknown-conversation', '대화를 먼저 시작하거나 재개해 주세요.');
    return this.turns.respond(record, input, options);
  }

  submitToolResult(input: { readonly conversationId: string; readonly callId: string; readonly result: JsonValue }): Promise<void> {
    return this.turns.submit(input.conversationId, input.callId, input.result);
  }

  answerPrompt(input: { readonly conversationId: string; readonly promptId: string; readonly answer: AiPromptAnswer }): Promise<void> {
    return this.turns.answer(input.conversationId, input.promptId, input.answer);
  }

  interrupt(conversationId: string, turnId: string): Promise<void> { return this.turns.interrupt(conversationId, turnId); }

  async getRateLimits(options?: OperationOptions): Promise<JsonObject> {
    aborted(options?.signal);
    const result = await this.rpc.request<JsonObject>('account/rateLimits/read', {});
    aborted(options?.signal);
    return result;
  }

  onRateLimits(listener: (limits: JsonObject) => void): () => void {
    this.rateListeners.add(listener);
    return () => { this.rateListeners.delete(listener); };
  }

  private handle(message: RpcMessage): void {
    this.auth.handle(message.method, message.params);
    if (message.method === 'account/rateLimits/updated') {
      for (const listener of this.rateListeners) { try { listener(message.params as JsonObject); } catch { /* 구독자 격리 */ } }
    }
    this.turns.handle(message);
  }

  async close(): Promise<void> {
    this.auth.close();
    this.rateListeners.clear();
    await this.rpc.close();
  }
}
