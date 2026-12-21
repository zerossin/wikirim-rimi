import type { AiModel, AiPrompt, AiPromptAnswer, AuthState, ConversationScope, JsonValue, MemoryEvent, Message, SourceScope, SyncState, Unsubscribe } from '@companion/core';
import type { CompanionBridge } from '@companion/core/electron';
import type { ApplyResult, Comparison } from '@companion/core/react';

export interface WikiChoice { readonly id: string; readonly title: string; readonly parentId: string | null }
export interface LocalConversation { readonly scope: ConversationScope; readonly title: string }
export interface Draft {
  readonly documentId: string | null;
  readonly baseRevisionId: string | null;
  readonly title: string;
  readonly body: string;
  readonly syntaxVersion: number;
}
export interface WikiComparison extends Comparison {
  readonly wikiId: string;
  readonly documentId: string | null;
  readonly previewUrl: string;
  readonly status: string;
  readonly syntaxVersion: number;
}
type SharedThread = {activeRequestId?:string;id:string;version:number;updatedAt:string;leaseUntil:string|null};
export interface SharedState {
  interrupted?: boolean; canResume?:boolean;
  desktopRequested?:boolean;
  thread?: SharedThread; threads: SharedThread[]; models:string[];
  notes:{id:string;kind:string;text:string}[];
  turns:{createdAt?:string;citations?:import('@companion/core/react').Citation[];status?:string;sequence:number;helpful?:boolean|null;feedbackComment?:string|null;hidden?:boolean;question:string;answer:string;changeId?:string;
    sources:{documentId:number;revisionId:number}[];
    trace?:{model:string;elapsedMs:number;inputTokens:number;outputTokens:number;warnings:string[]}}[];
}
export interface WikirimState {
  readonly revision: number;
  readonly wikiStatus: 'disconnected' | 'authorizing' | 'connected';
  readonly serverUrl: string;
  readonly notice: string;
  readonly persistence: 'encrypted' | 'memory';
  readonly auth: AuthState;
  readonly loginCode: string;
  readonly models: readonly AiModel[];
  readonly modelId: string;
  readonly effort: string;
  readonly mcpCommands: { readonly codex: string; readonly claude: string } | null;
  readonly wikis: readonly WikiChoice[];
  readonly source: SourceScope | null;
  readonly conversations: readonly LocalConversation[];
  readonly scope: ConversationScope | null;
  readonly sync: SyncState | null;
  readonly syncing: boolean;
  readonly documents: readonly { readonly id: string; readonly title: string; readonly revisionId: string; readonly canon: boolean }[];
  readonly mapIds: readonly string[];
  readonly memories: readonly MemoryEvent[];
  readonly legacyProvider?: boolean;
  readonly shared: boolean;
  readonly webCode: string | null;
  readonly responding: boolean;
  readonly prompts: readonly AiPrompt[];
  readonly draft: Draft | null;
  readonly comparison: WikiComparison | null;
  readonly awaitingWeb: boolean;
}

/** 앱 전용 동작만 열거한다. URL·파일·셸·범용 IPC 실행은 제공하지 않는다. */
export interface WikirimBridge {
  getState(): Promise<WikirimState>;
  copyMcpCommand(client: 'codex' | 'claude'): Promise<void>;
  readMessage(id: string): Promise<Message | null>;
  onState(listener: (state: WikirimState) => void): Unsubscribe;
  connectWiki(serverUrl: string): Promise<void>;
  cancelWiki(): Promise<void>;
  disconnectWiki(): Promise<void>;
  refreshWikis(): Promise<void>;
  loginAi(): Promise<void>;
  cancelAi(): Promise<void>;
  logoutAi(): Promise<void>;
  selectWorld(rootId: string, viewId: string): Promise<void>;
  relay(source:SourceScope,session:string,model:string,label:string):Promise<void>;
  personalSettings(source:SourceScope,action:string,value:string):Promise<{webRelay:boolean;api:boolean;plan:boolean;linked:boolean;email?:string|undefined;unconfirmed?:boolean;models:{id:string;label:string}[];memory:boolean}>;
  sharedChat(source:SourceScope, body:object):Promise<SharedState>;
  checkUpdates():Promise<void>;
  sharedLink(source:SourceScope,kind:'document'|'change'|'slug'|'usage',id:string,revision:number,quote?:string):Promise<void>;
  toggleConversationLink(): Promise<void>;
  synchronize(): Promise<void>;
  pauseSync(): Promise<void>;
  newConversation(modeId: string): Promise<void>;
  selectConversation(id: string): Promise<void>;
  selectModel(id: string): Promise<void>;
  selectEffort(effort: string): Promise<void>;
  answerPrompt(id: string, answer: AiPromptAnswer): Promise<void>;
  selectMap(ids: readonly string[]): Promise<void>;
  remember(input: { readonly messageId: string; readonly kind: MemoryEvent['kind']; readonly text: string; readonly replacesId?: string }): Promise<void>;
  startDraft(messageId?: string): Promise<void>;
  editTarget(documentId: string | null, body?: string): Promise<void>;
  propose(draft: Draft): Promise<void>;
  approve(comparison: Comparison): Promise<ApplyResult>;
  confirmWeb(): Promise<void>;
  checkChange(): Promise<void>;
  revise(): Promise<void>;
  discard(): Promise<void>;
  openPreview(): Promise<void>;
  openEvidence(messageId: string, index: number, cited: boolean): Promise<void>;
  openResult(): Promise<void>;
}

export interface RendererWindow extends Window { readonly companion: CompanionBridge; readonly wikirim: WikirimBridge }
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('입력을 확인해 주세요.');
  return value as Record<string, unknown>;
}
export function string(value: unknown, max = 32_768): string {
  if (typeof value !== 'string' || !value.length || value.length > max) throw new Error('입력을 확인해 주세요.');
  return value;
}
export function positiveId(value: unknown): string {
  const id = String(value);
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw new Error('대상 식별자를 확인해 주세요.');
  return id;
}
export function sameScope(a: ConversationScope | null, b: ConversationScope | null): boolean {
  if (!a || !b) return a === b;
  return sourceKey(a.source) === sourceKey(b.source) && a.conversationId === b.conversationId && a.modeId === b.modeId && a.branchId === b.branchId;
}
export function sourceKey(scope: SourceScope): string {
  return JSON.stringify([scope.serverId, scope.accountId, scope.rootId, scope.viewId]);
}
export function structured(value: JsonValue): Record<string, unknown> {
  const result = record(value);
  if (result.isError) throw new Error('위키림 요청을 완료하지 못했습니다. 권한과 변경 상태를 확인하세요.');
  return record(result.structuredContent);
}
