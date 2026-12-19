/** 위키림을 전혀 모르는 두 번째 앱의 합성 계약 수용 시험. 실행 서비스는 후속 작업이다. */
import type {
  AiProvider, AppDefinition, MemoryStore, RetrievalService, SourceAdapter,
  SourceDocument, SourceScope, ToolRegistry, UpdateService,
} from '@companion/core';
import type { CompanionBridge } from '@companion/core/electron';
import type { CompanionViewProps } from '@companion/core/react';

const scope: SourceScope = { serverId: 'test-server', accountId: 'test-account', rootId: 'test-root', viewId: 'test-view' };
const document: SourceDocument = {
  source: { scope, documentId: 'test-document', revisionId: 'test-revision', sourceViewId: 'test-view', version: 'opaque-version' },
  title: '합성 자료', aliases: ['시험'], isEffectiveCanon: true,
  body: '공개 계약 확인을 위한 합성 문장입니다.', syntaxVersion: 'test-1', outgoingLinks: [],
};

const source: SourceAdapter = {
  id: 'sample-source',
  async listScopes() { return [scope]; },
  async getManifest() { return { status: 'complete', scope, etag: 'test-etag', cursor: 'test-cursor', entries: [document], metadata: {} }; },
  async getDocument() { return document; },
};

const provider: AiProvider = {
  id: 'sample-provider',
  async getAuthState() { return { status: 'signed-out' }; },
  async login(method) { return { loginId: 'sample-login', method, verificationUrl: 'https://example.invalid', expiresAt: '2030-01-01T00:00:00Z' }; },
  async cancelLogin() {}, async logout() {},
  onAuthState() { return () => {}; },
  async listModels() { return [{ id: 'sample-model', name: '합성 모델' }]; },
  async startConversation() { return { id: 'test-conversation' }; },
  async resumeConversation(id) { return { id }; },
  async deleteConversation() {}, async answerPrompt() {},
  async *respond() { yield { type: 'completed', turnId: 'test-turn' }; },
  async submitToolResult() {}, async interrupt() {},
};

const memory: MemoryStore = {
  async appendMessage() {}, async listMessages() { return []; },
  async appendEvent() {}, async listEvents() { return []; },
  async getCurrent() { return []; }, async invalidateSource() {},
};
const retrieval: RetrievalService = {
  async search() { return []; }, async findAliases() { return []; }, async followLinks() { return []; },
};
const tools: ToolRegistry = {
  register() {}, listForModel() { return []; },
  async executeModel() { return null; }, async executeUser() { return null; },
};
const updates: UpdateService = {
  feed: { appId: 'sample', repository: 'example/sample', channel: 'test' },
  getState() { return { status: 'idle' }; }, subscribe() { return () => {}; },
  async check() {}, async download() {}, async restartWhenSafe() {},
};
const app: AppDefinition<(name: string) => string> = {
  id: 'sample', name: '시험 앱', instructions: '합성 자료만 사용합니다.',
  sources: [source], tools: [],
  modes: [{ id: 'sample', name: '시험', instructions: '', canonOnly: true, allowDocumentChanges: false }],
  screens: [{ id: 'sample', title: '시험 화면', screen: (name) => name }],
};
const bridge: CompanionBridge = {
  getAuthState: () => provider.getAuthState(),
  listMessages: (scope, limit) => memory.listMessages(scope, limit),
  async sendMessage() {}, async interrupt() {}, onMessage() { return () => {}; },
};
const view: CompanionViewProps<(name: string) => string> = { app, bridge, context: { scope: null } };
void [retrieval, tools, updates, view];

// @ts-expect-error 공개 계약에는 임의 IPC 실행이 없다.
bridge.invoke('arbitrary-channel');
// @ts-expect-error 공개 계약에는 비밀 조회가 없다.
bridge.getToken();
// @ts-expect-error 화면에 main의 자료 어댑터를 노출하지 않는다.
view.app.sources;
// @ts-expect-error 화면에 도구 실행 함수를 노출하지 않는다.
view.app.tools;
// @ts-expect-error 모든 범위 식별자가 있어야 한다.
const incompleteScope: SourceScope = { serverId: 'test-server' };
void incompleteScope;
// @ts-expect-error 내부 계약 경로는 package exports에 없다.
type PrivateContract = import('@companion/core/src/contracts/common.js').JsonValue;
