import { PersonalModels } from './personal.js';
import type { SourceScope, DevicePrompt } from '@companion/core';
import { ConversationLink } from './conversation.js';
import { randomUUID } from 'node:crypto';
import type { AiPromptAnswer, AiProvider, AuthState, ConversationScope, MemoryEvent, MemoryStore, RetrievalService, SyncEngine, ToolContext } from '@companion/core';
import type { CompanionServices, SecretStore } from '@companion/core/electron';
import type { Comparison } from '@companion/core/react';
import { ChatFlow } from './chat.js';
import { ChangeFlow } from './changes.js';
import { ConnectionIssue, WikiConnection } from './connection.js';
import type { Draft, WikirimBridge, WikirimState } from './contracts.js';
import { positiveId, sameScope, sourceKey, string } from './contracts.js';
import { Preferences } from './preferences.js';
import { ToolResults } from './results.js';
import { ThreadFlow } from './threads.js';
import { WorldFlow } from './world.js';
import { wikirimMode } from '../prompts/world.js';
import { webLink } from './links.js';
import { worldToolSession } from './local-tools.js';

export class WikirimApplication {
  readonly connection: WikiConnection;
  readonly world: WorldFlow;
  readonly changes: ChangeFlow;
  readonly chat: ChatFlow;
  readonly services: CompanionServices;
  private readonly threads: ThreadFlow;
  private scope: ConversationScope | null = null;
  private providerPromise: Promise<AiProvider> | null = null;
  private auth: AuthState = { status: 'signed-out' };
  private models: WikirimState['models'] = [];
  private loginId = '';
  private loginCode = '';
  private aiGeneration = 0;
  private notice = '';
  private revision = 0;
  private closed = false;
  private link: ConversationLink | null = null;
  private suspended = false;
  private unsubscribeAuth = () => {};
  private readonly listeners = new Set<(state: WikirimState) => void>();
  constructor(private readonly options: { preferences: Preferences; memory: MemoryStore; retrieval: RetrievalService; sync: SyncEngine;
    planHost?: string; secrets: SecretStore; provider?: () => Promise<AiProvider>; open: (url: string) => Promise<void>; fetch?: typeof fetch;
    mcp?: { commands: NonNullable<WikirimState['mcpCommands']>; copy: (command: string) => void }; beginActivity?: () => () => void }) {
    const changed = () => { void this.publish(); };
    const notice = (text: string) => { this.notice = text; changed(); };
    this.connection = new WikiConnection({ allowApply: !!options.provider, preferences: options.preferences, secrets: options.secrets, openBrowser: options.open, changed,
      ...(options.fetch ? { fetch: options.fetch } : {}) });
    const results = new ToolResults();
    this.world = new WorldFlow({ ...options, connection: this.connection, results, context: () => this.contextOrNull(), changed, notice,
      comparison: async (value, context) => this.changes.receive(value, context) });
    this.threads = new ThreadFlow({ preferences: options.preferences, memory: options.memory, documents: (scope) => options.sync.getDocuments(scope.source), mapIds: () => this.world.mapIds,
      evidence: (scope, sources) => this.world.contextEvidence(scope, sources) });
    this.changes = new ChangeFlow({ context: () => this.context(), registry: () => this.world.registry(), approvals: this.world.approvals,
      current: (context) => this.world.current(context), ready: () => this.world.ready(this.context().scope), denied: () => this.connection.denied(), changed, notice, open: options.open });
    this.chat = new ChatFlow({ memory: options.memory, provider: () => this.provider(), scope: () => this.scope,
      registry: () => this.world.registry(), context: () => this.context(), model: () => options.preferences.data.modelId,
      effort: () => options.preferences.data.effort || this.models.find((model) => model.id === options.preferences.data.modelId)?.defaultEffort || '',
      changeNote: () => this.changes.contextNote(), threads: this.threads, results, toolSources: (name, result, scope, args) => this.world.toolSources(name, result, scope, args), ready: () => this.ready(), changed, notice });
    this.services = { getAuthState: async () => this.auth,
      isScopeAllowed: (scope) => !this.closed && !this.suspended && sameScope(scope, this.scope),
      listMessages: (scope, limit) => this.withActivity(async () => { this.assertScope(scope); return options.memory.listMessages(scope, limit); }),
      sendMessage: (input) => this.withActivity(() => this.chat.send(input)), interrupt: (scope) => this.withActivity(async () => { this.assertScope(scope); await this.chat.interrupt(); }),
      onMessage: (listener) => this.chat.onMessage(listener) };
  }
  async withActivity<T>(action: () => Promise<T>): Promise<T> {
    const end = this.options.beginActivity?.();
    try { if (this.closed || this.suspended) throw new Error('앱을 다시 준비하고 있습니다.'); return await action(); }
    finally { end?.(); }
  }
  async suspend(): Promise<void> {
    this.unlink(); this.relaySession = ''; this.suspended = true; this.aiGeneration++; this.unsubscribeAuth();
    try { await this.world.closeRemote(); }
    finally { this.connection.close(); this.providerPromise = null; this.threads.detach(); }
    await this.options.preferences.save();
  }
  async resume(): Promise<void> {
    await this.connection.restore(); this.connection.notice = '';
    await this.refreshAi(); this.suspended = false; await this.publish();
  }
  async initialize(): Promise<void> {
    await this.options.preferences.load();
    this.scope = this.options.preferences.data.conversations.find((item) => this.world.source && sourceKey(item.scope.source) === sourceKey(this.world.source))?.scope ?? null;
    try { await this.connection.restore(); } catch { this.notice = '저장된 연결을 확인할 수 없습니다. 로컬 기록은 열 수 있습니다.'; }
    try { await this.refreshAi(); } catch { this.auth = { status: 'error', code: 'unavailable', message: 'ChatGPT 실행 환경을 준비할 수 없습니다. 설치 상태를 확인하세요.' }; }
  }
  private async provider(): Promise<AiProvider> {
    if (!this.options.provider) throw new Error('위키를 선택하고 리미에서 모델을 연결하세요.');
    if (!this.providerPromise) this.providerPromise = this.options.provider().then((provider) => {
      this.unsubscribeAuth = provider.onAuthState((auth) => {
        this.auth = auth;
        if (auth.status !== 'signed-in') { this.unlink(); this.models = []; }
        if (auth.status === 'signed-in') { this.loginId = ''; this.loginCode = ''; void this.refreshModels(provider).catch(() => { this.notice = '모델 목록을 불러오지 못했습니다.'; }); }
        void this.publish();
      });
      return provider;
    }).catch((error: unknown) => { this.providerPromise = null; throw error; });
    return this.providerPromise;
  }
  private async refreshAi(): Promise<void> {
    if (!this.options.provider) return;
    const provider = await this.provider(); this.auth = await provider.getAuthState();
    if (this.auth.status === 'signed-in') await this.refreshModels(provider);
  }
  private async refreshModels(provider: AiProvider): Promise<void> {
    const generation = this.aiGeneration;
    const models = await provider.listModels();
    if (generation !== this.aiGeneration || this.closed || this.auth.status !== 'signed-in') return;
    this.models = models;
    if (!this.models.some((model) => model.id === this.options.preferences.data.modelId)) {
      this.options.preferences.data.modelId = this.models[0]?.id ?? ''; await this.options.preferences.save();
    }
    await this.alignEffort();
    await this.publish();
  }
  /** 모델을 바꾸면 그 모델이 허용하지 않는 추론 강도를 모델 기본값으로 되돌린다. */
  private async alignEffort(): Promise<void> {
    const { effort, modelId } = this.options.preferences.data;
    if (!effort || this.models.find((model) => model.id === modelId)?.efforts?.includes(effort)) return;
    this.options.preferences.data.effort = '';
    await this.options.preferences.save();
  }
  private contextOrNull(): ToolContext | null {
    return this.scope ? { scope: this.scope, connectionId: this.connection.connectionId, actor: 'model' } : null;
  }
  private context(): ToolContext { const context = this.contextOrNull(); if (!context) throw new Error('대화를 선택하세요.'); return context; }
  openToolSession() { return worldToolSession(this.world, structuredClone(this.context())); }
  private assertScope(scope: ConversationScope): void { if (!sameScope(scope, this.scope)) throw new Error('현재 대화가 아닙니다.'); }
  private async ready(): Promise<void> {
    if (!this.scope || this.auth.status !== 'signed-in' || !this.models.some((model) => model.id === this.options.preferences.data.modelId)) throw new Error('위키림 자료와 ChatGPT 연결을 확인하세요.');
    await this.world.ready(this.scope);
  }
  private visibleSelection() {
    const connected = this.connection.status === 'connected';
    const matches = (s:SourceScope)=> !connected || (s.accountId===this.connection.accountId && s.serverId===this.connection.serverUrl && this.connection.wikis.some(w=>w.id===s.viewId));
    const source = this.world.source && matches(this.world.source) ? this.world.source : null;
    const scope = this.scope && matches(this.scope.source) ? this.scope : null;
    return {source,scope,conversations:this.options.preferences.data.conversations.filter(item=>matches(item.scope.source))};
  }
  async getState(): Promise<WikirimState> {
    const revision = ++this.revision;
    const {source,scope,conversations} = this.visibleSelection();
    const [sync, documents, memories] = await Promise.all([source ? this.options.sync.getState(source) : null,
      source ? this.world.documents() : [], scope ? this.options.memory.getCurrent(scope) : []]);
    return { revision, wikiStatus: this.connection.status, serverUrl: this.connection.serverUrl, notice: this.notice || this.connection.notice, mcpCommands: this.options.mcp?.commands ?? null,
      persistence: this.options.secrets.persistence, auth: this.auth, loginCode: this.loginCode, models: this.models, modelId: this.options.preferences.data.modelId, effort: this.options.preferences.data.effort,
      wikis: this.connection.wikis, source, conversations, scope,
      sync: sync ? { status: sync.status, processed: sync.processed, total: sync.total,
        ...(sync.available !== undefined ? { available: sync.available } : {}), ...(sync.pending !== undefined ? { pending: sync.pending } : {}),
        ...(sync.lastSuccessAt !== undefined ? { lastSuccessAt: sync.lastSuccessAt } : {}), ...(sync.retryAt !== undefined ? { retryAt: sync.retryAt } : {}) } : null,
      syncing: this.world.syncing,
      documents: documents.map((doc) => ({ id: doc.source.documentId, title: doc.title, revisionId: doc.source.revisionId, canon: doc.isEffectiveCanon })),
      legacyProvider: !!this.options.provider, shared: this.connection.shared && this.connection.status === 'connected', webCode: this.link?.key ?? null, mapIds: source ? this.world.mapIds : [], memories, responding: this.chat.responding, prompts: this.chat.prompts, draft: this.changes.draft, comparison: this.changes.comparison, awaitingWeb: this.changes.awaitingWeb };
  }
  onState(listener: (state: WikirimState) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  async copyMcpCommand(client: 'codex' | 'claude'): Promise<void> {
    if (!this.options.mcp || !['codex', 'claude'].includes(client)) throw new Error('등록 명령을 준비할 수 없습니다.');
    this.options.mcp.copy(this.options.mcp.commands[client]);
    this.notice = '등록 명령을 복사했습니다.'; await this.publish();
  }
  async reportFailure(error: unknown): Promise<void> {
    this.notice = error instanceof ConnectionIssue ? error.message : '요청을 완료하지 못했습니다. 연결과 선택한 대상을 확인하세요.';
    await this.publish();
  }
  private async publish(): Promise<void> {
    if (this.closed || !this.listeners.size) return;
    try { const state = await this.getState(); if (!this.closed) for (const listener of this.listeners) listener(state); }
    catch { /* 창을 닫는 동안 worker가 종료된 경우 이벤트를 발행하지 않는다. */ }
  }
  private sharedWiki(input:Record<string,unknown>) {
    const active = this.world.source;
    if (!this.connection.shared || !active || this.closed || this.suspended ||
      active.serverId!==input.serverId || active.accountId!==input.accountId ||
      active.rootId!==input.rootId || active.viewId!==input.viewId) throw new Error('현재 위키를 확인하세요.');
    this.connection.assertSource(active);
    return positiveId(active.viewId);
  }
  private personal(source:Record<string,unknown>) {
    return new PersonalModels(this.options,()=>{this.sharedWiki(source);return this.world.source!;});
  }
  private desktopRelayEnabled() {
    const url=this.connection.serverUrl;
    return !!this.options.planHost && (url === 'https://wikirim.com' ||
      (url === 'http://localhost:18135' && url === process.env.RIMI_F1_ORIGIN));
  }
  private relayAccount(source: Record<string,unknown>) {
    const active = this.world.source;
    if (!active || active.serverId!==source.serverId || active.accountId!==source.accountId) throw new Error('로그인한 계정을 확인하세요.');
    this.sharedWiki({...active});
    return active;
  }
  private relaySession = '';
  private webModels?: {serverId:unknown;accountId:unknown;models:{id:string;label:string}[]};
  async relay(source:Record<string,unknown>,session:string,model:string,label:string) {
    const wiki=positiveId(this.relayAccount(source).viewId);
    if(!this.desktopRelayEnabled() || !/^[a-f0-9-]{36}$/.test(session)) throw new Error();
    const send=(payload:object)=>this.connection.request('/api/mcp/chat/'+wiki,'POST',{...payload,accountWide:true},['wiki:read','wiki:chat','wiki:propose']);
    if(!model){
      if(this.relaySession===session)this.relaySession='';
      await send({action:'relayStop',session});
      return;
    }
    this.relaySession=session;
    const catalog=this.webModels;
    const models=catalog && catalog.serverId===source.serverId && catalog.accountId===source.accountId
      ? catalog.models.filter(m=>m.id!==model).slice(0,64) : [];
    const result=await send({action:'relayWait',session,label,images:true,models});
    this.relayAccount(source);
    if(!result.device||this.relaySession!==session)return;
    const prompt=result.device as DevicePrompt & {model?:string};
    const target=prompt.model ?? model;
    if(target!==model && !models.some(m=>m.id===target)) throw new Error('모델을 다시 선택해 주세요.');
    await this.withActivity(async () => {
      const modelsForDevice=new PersonalModels(this.options,()=>this.relayAccount(source));
      const generated=await watchedInference(prompt,()=>send({action:'relayWatch',session,ticket:prompt.ticket}),
        signal=>modelsForDevice.generate('device/chatgpt',target,prompt,signal));
      if (!generated) return;
      this.relayAccount(source);
      if(this.relaySession===session)await send({action:'relayReply',session,ticket:prompt.ticket,result:{...generated,responseModel:target}});
    });
  }
  async personalSettings(source:Record<string,unknown>,action:string,value:string) {
    const settings = await this.personal(source).configure(action,value);
    this.webModels={serverId:source.serverId,accountId:source.accountId,models:settings.models};
    return {...settings, webRelay:this.desktopRelayEnabled()};
  }
  async sharedChat(source:Record<string,unknown>,body:Record<string,unknown>) {
    const wiki=this.sharedWiki(source);
    if(!['open','read','remember','forget','feedback','send','delete','interrupt'].includes(String(body.action))) throw new Error('허용되지 않은 요청입니다.');
    const {deviceModel,...wire}=body;
    delete wire.desktopReady;
    const send=async (payload:object)=>{
      this.sharedWiki(source);
      const result=await this.connection.request('/api/mcp/chat/'+wiki,'POST',payload,['wiki:read','wiki:chat','wiki:propose']);
      this.sharedWiki(source);
      return result;
    };
    const provider=body.action==='send' ? String(body.model ?? '') : '';
    const local=['device/openai','device/ollama','device/chatgpt'].includes(provider);
    if(local && (typeof deviceModel!=='string'||!/^[\w.:/-]{1,96}$/.test(deviceModel))) throw new Error('모델 이름을 확인하세요.');
    if(this.desktopRelayEnabled() && ['open','read'].includes(String(wire.action)))wire.desktopReady=true;
    let result=await send(wire);
    for(let round=0;result.device;round++){
      const prompt=result.device as DevicePrompt;
      if(!local || typeof prompt.ticket!=='string' || round>=9) throw new Error();
      const reply={action:'deviceReply',ticket:prompt.ticket};
      let generated;
      try {
        generated=await watchedInference(prompt,()=>send({action:'deviceWatch',ticket:prompt.ticket}),
          signal=>this.personal(source).generate(provider,String(deviceModel),prompt,signal));
        if(!generated) return {...await send({action:'read',threadId:wire.threadId}),interrupted:true};
      }
      catch {await send({...reply,result:null}).catch(()=>{});throw new Error('개인 모델 연결을 확인하세요.');}
      result=await send({...reply,result:{...generated,maxRounds:9,responseModel:String(deviceModel)}});
    }
    return result;
  }
  async sharedLink(source:Record<string,unknown>,kind:string,id:string,revision:number,quote="") {
    const wiki=this.sharedWiki(source);
    if(kind==='usage')return this.options.open('https://chatgpt.com/settings/usage');
    if(kind==='slug'){
      const slug=decodeURIComponent(id);
      if(!/^[\p{L}\p{N}-]{1,120}$/u.test(slug))throw new Error();
      return this.options.open(webLink(this.connection.serverUrl,'/wiki/'+wiki+'/document/slug/'+encodeURIComponent(slug)));
    }
    if(!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error();
    const path=kind==='change' ? 'changes/'+id : 'document/'+positiveId(id)+'/version/'+positiveId(revision);
    const evidence=kind==='document' && quote.length>=6 ? '#:~:text='+encodeURIComponent(quote).replaceAll('-','%2D') : '';
    await this.options.open(webLink(this.connection.serverUrl,'/wiki/'+wiki+'/'+path+evidence));
  }
  private unlink() { this.link?.stop(); this.link = null; }
  async toggleConversationLink(): Promise<void> {
    if (this.link) { this.unlink(); await this.publish(); return; }
    const scope = this.context().scope;
    await this.ready(); this.assertScope(scope);
    if (this.link || this.suspended || this.closed) return;
    const link = new ConversationLink(scope, this.connection, {
      history: async () => {
        await this.ready(); this.assertScope(scope);
        const messages = await this.services.listMessages(scope, 12);
        return this.world.visibleHistory(scope, messages);
      },
      busy: () => this.chat.responding,
      review: () => this.changes.needsReview || this.chat.prompts.length > 0,
      send: text => this.services.sendMessage({ scope, text }),
      ended: () => { if (this.link === link) { this.link = null; this.notice = '웹 연결이 종료됐습니다.'; void this.publish(); } },
    });
    this.link = link; await link.start(); await this.publish();
  }
  private async transition(): Promise<void> {
    this.unlink();
    this.changes.clear();
    await this.chat.interrupt(); await this.world.stop();
    this.notice = '';
  }
  async connectWiki(server: string): Promise<void> { await this.transition(); await this.world.closeRemote(); await this.connection.begin(string(server, 2048)); }
  async cancelWiki(): Promise<void> { this.connection.cancel(); await this.publish(); }
  async disconnectWiki(): Promise<void> { await this.transition(); await this.world.closeRemote(); await this.connection.disconnect(); await this.publish(); }
  async refreshWikis(): Promise<void> { await this.connection.loadWikis(); await this.publish(); }
  async loginAi(): Promise<void> {
    const provider = await this.provider(); const generation = ++this.aiGeneration;
    const login = await provider.login('browser');
    if (generation !== this.aiGeneration) { await provider.cancelLogin(login.loginId); return; }
    const url = new URL(login.verificationUrl);
    if (url.protocol !== 'https:' || !['auth.openai.com', 'chatgpt.com'].includes(url.hostname)) throw new Error('ChatGPT 로그인 주소를 확인할 수 없습니다.');
    this.loginId = login.loginId; this.loginCode = login.userCode ?? '';
    await this.options.open(url.href); await this.publish();
  }
  async cancelAi(): Promise<void> {
    this.aiGeneration++; const id = this.loginId; this.loginId = ''; this.loginCode = '';
    const provider = await this.provider();
    if (id) await provider.cancelLogin(id);
    this.auth = await provider.getAuthState(); await this.publish();
  }
  async logoutAi(): Promise<void> {
    await this.transition(); await this.cancelAi();
    const provider = await this.provider();
    await this.threads.forget(provider); await provider.logout(); this.models = [];
    await this.refreshAi(); await this.publish();
  }
  async selectWorld(rootId: string, viewId: string): Promise<void> {
    await this.transition(); this.scope = null;
    await this.world.select(rootId, viewId, !!this.options.provider); this.connection.notice = ''; await this.publish();
  }
  async synchronize(): Promise<void> { await this.withActivity(async () => { await this.transition(); await this.world.synchronize(); await this.publish(); }); }
  async pauseSync(): Promise<void> { this.world.pause(); }
  async newConversation(modeId: string): Promise<void> {
    wikirimMode(modeId);
    await this.transition();
    const source = this.world.source;
    if (!source) throw new Error('먼저 세계관을 선택하세요.');
    this.scope = { source: { ...source }, conversationId: randomUUID(), branchId: randomUUID(), modeId };
    const count = this.options.preferences.data.conversations.length + 1;
    this.options.preferences.data.conversations.push({ scope: this.scope, title: `${modeId === 'play' ? '설정놀이' : '대화'} ${count}` });
    await this.options.preferences.save(); await this.publish();
  }
  async selectConversation(id: string): Promise<void> {
    const item = this.options.preferences.data.conversations.find((conversation) => conversation.scope.conversationId === id);
    if (!item) throw new Error('저장된 대화가 아닙니다.');
    await this.transition(); await this.world.closeRemote();
    this.scope = item.scope; this.options.preferences.data.source = item.scope.source;
    await this.options.preferences.save(); await this.publish();
  }
  async selectModel(id: string): Promise<void> {
    if (!this.models.some((model) => model.id === id)) throw new Error('사용할 수 있는 모델을 선택하세요.');
    await this.transition(); this.options.preferences.data.modelId = id;
    await this.alignEffort();
    await this.options.preferences.save(); await this.publish();
  }
  async selectEffort(effort: string): Promise<void> {
    const model = this.models.find((item) => item.id === this.options.preferences.data.modelId);
    if (effort && !model?.efforts?.includes(effort)) throw new Error('이 모델에서 쓸 수 있는 추론 강도를 선택하세요.');
    this.options.preferences.data.effort = effort;
    await this.options.preferences.save(); await this.publish();
  }
  async answerPrompt(id: string, answer: AiPromptAnswer): Promise<void> { await this.chat.answerPrompt(id, answer); }
  async selectMap(ids: readonly string[]): Promise<void> { await this.transition(); await this.world.selectMap(ids); await this.publish(); }
  async remember(input: Parameters<WikirimBridge['remember']>[0]): Promise<void> {
    const scope = this.context().scope;
    const message = (await this.options.memory.listMessages(scope, 200)).find((item) => item.id === input.messageId);
    if (!message) throw new Error('현재 대화의 발화를 선택하세요.');
    const kinds = ['decision', 'open-setting', 'preference', 'question', 'play-assumption'];
    if (!kinds.includes(input.kind)) throw new Error('기억 종류를 선택하세요.');
    const kind = scope.modeId === 'play' ? 'play-assumption' : input.kind;
    const confirmed = message.role === 'user' && ['decision', 'preference'].includes(kind);
    const event: MemoryEvent = { id: randomUUID(), scope, kind, status: confirmed ? 'confirmed' : 'unresolved',
      text: string(input.text, 4000), sourceMessageId: message.id, sources: message.evidence.map((item) => item.source),
      createdAt: new Date().toISOString(), ...(input.replacesId ? { replacesId: input.replacesId } : {}) };
    this.assertScope(scope); await this.options.memory.appendEvent(event); await this.publish();
  }
  async startDraft(messageId?: string): Promise<void> {
    let body = '';
    if (messageId) {
      const scope = this.context().scope;
      if (scope.modeId !== 'play') throw new Error('설정놀이 발화를 선택하세요.');
      const message = (await this.options.memory.listMessages(scope, 200)).find((item) => item.id === messageId);
      if (!message) throw new Error('옮길 발화가 없습니다.');
      this.assertScope(scope);
      body = message.text;
      await this.newConversation('normal');
    } else if (this.scope?.modeId !== 'normal') await this.newConversation('normal');
    this.changes.clear(); this.changes.draft = { documentId: null, baseRevisionId: null, title: '', body, syntaxVersion: 3 };
    await this.publish();
  }
  async editTarget(id: string | null, body?: string): Promise<void> { await this.changes.editTarget(id, body); }
  async propose(draft: Draft): Promise<void> { await this.withActivity(() => this.changes.propose(draft)); }
  approve(item: Comparison) { return this.withActivity(() => this.changes.approve(item)); }
  async confirmWeb(): Promise<void> { await this.withActivity(() => this.changes.confirmWeb()); }
  async checkChange(): Promise<void> { await this.changes.check(); }
  async revise(): Promise<void> { await this.changes.revise(); }
  async discard(): Promise<void> {
    this.world.approvals.clear();
    await this.changes.openPreview();
    this.notice = '웹에서 변경안을 거절하세요. 거절 결과는 ‘등록 상태 확인’에서 확인할 수 있습니다.'; await this.publish();
  }
  async openPreview(): Promise<void> { await this.changes.openPreview(); }
  async openResult(): Promise<void> { await this.changes.openResult(); }
  async openEvidence(messageId: string, index: number, cited: boolean): Promise<void> {
    const scope = this.context().scope;
    const message = (await this.options.memory.listMessages(scope, 200)).find((item) => item.id === messageId);
    const evidence = message?.evidence[index];
    if (!evidence || !Number.isSafeInteger(index)) throw new Error('현재 대화의 근거를 선택하세요.');
    const url = new URL(webLink(scope.source.serverId, evidence.url ?? ''));
    url.search = ''; url.hash = '';
    if (cited) url.pathname = `/wiki/${scope.source.viewId}/document/${positiveId(evidence.source.documentId)}/version/${positiveId(evidence.source.revisionId)}`;
    else url.pathname = `/wiki/${scope.source.viewId}/document/${positiveId(evidence.source.documentId)}`;
    await this.options.open(url.href);
  }
  async readMessage(id: string) {
    const scope = this.context().scope;
    let limit = 200;
    while (true) {
      const messages = await this.options.memory.listMessages(scope, limit);
      this.assertScope(scope);
      const message = messages.find((item) => item.id === id);
      if (message) return message;
      if (messages.length < limit) return null;
      limit *= 2;
    }
  }
  async close(): Promise<void> {
    await this.transition(); await this.world.closeRemote(); this.connection.close(); this.unsubscribeAuth(); this.closed = true; this.listeners.clear();
  }
}

async function watchedInference<T>(prompt: DevicePrompt, watch:()=>Promise<Record<string,unknown>>, infer:(signal:AbortSignal)=>Promise<T>) {
  const cancel=new AbortController();
  if(prompt.interruptible) void watch().then(state=>{
    if(state.interrupted===true)cancel.abort();
  }).catch(()=>{ /* Older servers may finish a ticket before its watcher arrives. */ });
  try {
    const result=await infer(cancel.signal);
    return cancel.signal.aborted ? undefined : result;
  } catch(error) {
    if(!cancel.signal.aborted) throw error;
    return undefined;
  }
}
