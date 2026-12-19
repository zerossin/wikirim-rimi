import type { JsonObject, JsonValue, OperationOptions } from './common.js';

export type AuthState =
  | { readonly status: 'signed-out' }
  | { readonly status: 'signing-in'; readonly loginId: string }
  | { readonly status: 'signed-in'; readonly accountLabel: string }
  | { readonly status: 'error'; readonly code: string; readonly message: string };

export interface LoginChallenge {
  readonly loginId: string;
  readonly method: 'browser' | 'device-code';
  readonly verificationUrl: string;
  readonly userCode?: string;
  readonly expiresAt: string;
}

export interface AiModel {
  readonly id: string;
  readonly name: string;
  /** 서버가 이 모델에 허용한 추론 강도. */
  readonly efforts?: readonly string[];
  readonly defaultEffort?: string;
}

export interface ProviderTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
}

export interface AiFileChange {
  readonly path: string;
  readonly kind: 'add' | 'delete' | 'update';
  readonly movePath?: string;
  readonly diff: string;
}

export interface AiQuestion {
  readonly id: string;
  readonly header: string;
  readonly question: string;
  readonly options: readonly { readonly label: string; readonly description: string }[];
  readonly allowOther: boolean;
  readonly secret: boolean;
}

/** 제공자가 사용자에게 묻는 요청. 답하기 전에는 실행되지 않는다. omitted는 화면에 다 싣지 못한 내용이 있다는 뜻이다. */
export type AiPrompt =
  | { readonly id: string; readonly kind: 'command'; readonly command: string; readonly cwd?: string; readonly reason?: string; readonly network?: string; readonly allowForSession: boolean; readonly omitted: boolean }
  | { readonly id: string; readonly kind: 'file-change'; readonly changes: readonly AiFileChange[]; readonly grantRoot?: string; readonly reason?: string; readonly allowForSession: boolean; readonly omitted: boolean }
  | { readonly id: string; readonly kind: 'permissions'; readonly permissions: string; readonly cwd: string; readonly reason?: string; readonly allowForSession: boolean }
  | { readonly id: string; readonly kind: 'external-app'; readonly server: string; readonly message: string; readonly url?: string }
  | { readonly id: string; readonly kind: 'form'; readonly server: string; readonly message: string; readonly schema: JsonObject }
  | { readonly id: string; readonly kind: 'provider-request'; readonly method: string; readonly params: JsonObject }
  | { readonly id: string; readonly kind: 'question'; readonly questions: readonly AiQuestion[] };

export type AiPromptAnswer =
  | { readonly decision: 'allow' | 'allow-for-session' | 'deny' }
  | { readonly response: JsonObject }
  | { readonly answers: { readonly [questionId: string]: readonly string[] } };

export type AiEvent =
  | { readonly type: 'text-delta'; readonly turnId: string; readonly text: string }
  | { readonly type: 'tool-call'; readonly turnId: string; readonly callId: string; readonly name: string; readonly arguments: JsonValue }
  | { readonly type: 'prompt'; readonly turnId: string; readonly prompt: AiPrompt }
  | { readonly type: 'prompt-resolved'; readonly turnId: string; readonly promptId: string }
  | { readonly type: 'completed'; readonly turnId: string }
  | { readonly type: 'interrupted'; readonly turnId: string }
  | { readonly type: 'error'; readonly turnId: string; readonly code: string; readonly message: string };

export interface ProviderConversation {
  readonly id: string;
}

/** 인증 비밀과 제공자 고유 프로토콜을 공개 계약으로 흘리지 않는다. */
export interface AiProvider {
  readonly id: string;
  getAuthState(): Promise<AuthState>;
  login(method: LoginChallenge['method'], options?: OperationOptions): Promise<LoginChallenge>;
  cancelLogin(loginId: string): Promise<void>;
  logout(): Promise<void>;
  onAuthState(listener: (state: AuthState) => void): () => void;
  listModels(options?: OperationOptions): Promise<readonly AiModel[]>;
  startConversation(input: { readonly modelId: string; readonly instructions: string; readonly tools: readonly ProviderTool[] }, options?: OperationOptions): Promise<ProviderConversation>;
  resumeConversation(id: string, options?: OperationOptions): Promise<ProviderConversation>;
  /** 제공자 쪽 대화 기록까지 지운다. 이어 가면 안 되는 대화를 넘길 때 쓴다. */
  deleteConversation(id: string, options?: OperationOptions): Promise<void>;
  respond(input: { readonly conversationId: string; readonly text: string; readonly modelId?: string; readonly effort?: string }, options?: OperationOptions): AsyncIterable<AiEvent>;
  submitToolResult(input: { readonly conversationId: string; readonly callId: string; readonly result: JsonValue }): Promise<void>;
  answerPrompt(input: { readonly conversationId: string; readonly promptId: string; readonly answer: AiPromptAnswer }): Promise<void>;
  interrupt(conversationId: string, turnId: string): Promise<void>;
}
