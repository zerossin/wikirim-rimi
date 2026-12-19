import { randomUUID } from 'node:crypto';
import type { ApprovalLedger, JsonObject, ToolContext, ToolRegistry } from '@companion/core';
import type { ApplyResult, Comparison } from '@companion/core/react';
import type { Draft, WikiComparison } from './contracts.js';
import { positiveId, record, string, structured } from './contracts.js';
import { proposalInput } from './tools.js';
import { webLink } from './links.js';

interface PendingApply {
  readonly item: WikiComparison;
  readonly context: ToolContext;
  readonly input: JsonObject;
  readonly resolve: (result: ApplyResult) => void;
}

export class ChangeFlow {
  comparison: WikiComparison | null = null;
  draft: Draft | null = null;
  awaitingWeb = false;
  private pending: PendingApply | null = null;
  private applying = false;
  private verifiedStatus: string | null = null;
  private resultDocumentId: string | null = null;
  constructor(private readonly options: {
    context: () => ToolContext; registry: () => ToolRegistry; approvals: ApprovalLedger;
    current: (context: ToolContext) => boolean; ready: () => Promise<void>; changed: () => void;
    denied: () => boolean;
    notice: (text: string) => void; open: (url: string) => Promise<void>;
  }) {}
  clear(): void {
    this.options.approvals.clear();
    this.pending?.resolve({ status: 'unknown' });
    this.verifiedStatus = null; this.pending = null; this.awaitingWeb = false; this.comparison = null; this.draft = null; this.resultDocumentId = null;
  }
  receive(view: Record<string, unknown>, context: ToolContext): void {
    if (!this.options.current(context) || context.scope.modeId !== 'normal') throw new Error('현재 일반 대화의 변경안이 아닙니다.');
    const item = comparisonOf(view, context);
    this.options.approvals.clear();
    this.pending?.resolve({ status: 'unknown' }); this.pending = null; this.awaitingWeb = false;
    this.verifiedStatus = null; this.comparison = item; this.draft = null;
    this.options.changed();
  }
  async editTarget(documentId: string | null, body?: string): Promise<void> {
    const context = this.options.context();
    if (context.scope.modeId !== 'normal') throw new Error('일반 대화에서 초안을 작성하세요.');
    if (body !== undefined && Buffer.byteLength(body) > 2 * 1024 * 1024) throw new Error('본문 크기를 확인하세요.');
    if (!documentId) {
      this.draft = { documentId: null, baseRevisionId: null, title: '', body: body ?? this.draft?.body ?? '', syntaxVersion: 3 };
    } else {
      await this.options.ready();
      if (!this.options.current(context)) throw new Error('편집 대상이 바뀌었습니다.');
      const view = structured(await this.options.registry().executeUser('get_document_source', {
        wikiId: Number(context.scope.source.viewId), documentId: Number(positiveId(documentId)),
      }, { ...context, actor: 'user' }));
      if (!this.options.current(context) || String(view.wikiId) !== context.scope.source.viewId || String(view.documentId) !== documentId) throw new Error('편집 대상이 바뀌었습니다.');
      this.draft = { documentId, baseRevisionId: positiveId(view.revisionId), title: string(view.title, 120),
        body: body ?? (this.draft?.body || String(view.content ?? '')), syntaxVersion: Number(view.syntaxVersion) };
    }
    this.comparison = null; this.options.approvals.clear(); this.options.changed();
  }
  async propose(draft: Draft): Promise<void> {
    await this.options.ready();
    const current = this.draft;
    if (!current || this.applying || draft.documentId !== current.documentId || draft.baseRevisionId !== current.baseRevisionId) throw new Error('초안의 편집 기준을 다시 확인하세요.');
    if (!draft.title.trim() || draft.title.length > 120 || Buffer.byteLength(draft.body) > 2 * 1024 * 1024 || ![1, 2, 3].includes(draft.syntaxVersion)) throw new Error('제목과 본문을 확인하세요.');
    const context = { ...this.options.context(), actor: 'user' as const };
    await this.options.registry().executeUser('propose_document_change', proposalInput(draft, context.scope.source.viewId), context);
  }
  async approve(displayed: Comparison): Promise<ApplyResult> {
    if (this.pending || this.applying) throw new Error('이미 등록 결과를 확인하고 있습니다.');
    this.applying = true;
    let context: ToolContext;
    let item: WikiComparison;
    let request: JsonObject;
    let result: ApplyResult | 'web';
    try {
      await this.options.ready();
      context = { ...this.options.context(), actor: 'user' as const };
      const current = this.comparison;
      if (!current || comparisonKey(current) !== comparisonKey(displayed)) throw new Error('표시한 변경안이 바뀌었습니다. 다시 비교하세요.');
      item = current;
      request = { changeId: item.id, approvedHash: item.contentHash, requestId: randomUUID() };
      result = await this.apply(item, context, request);
    }
    finally { this.applying = false; }
    if (result !== 'web') return result;
    if (!this.options.current(context) || this.comparison !== item) return { status: 'unknown' };
    const waiting = new Promise<ApplyResult>((resolve) => { this.pending = { item, context, input: request, resolve }; });
    this.awaitingWeb = true;
    this.options.notice('웹에서 같은 변경안을 승인한 뒤 ‘웹 승인 후 등록 확인’을 누르세요.');
    this.options.changed();
    try { await this.options.open(item.previewUrl); }
    catch { this.options.notice('웹 화면을 열지 못했습니다. 전체 미리보기로 다시 열어 주세요.'); }
    return waiting;
  }
  private async apply(item: WikiComparison, context: ToolContext, input: JsonObject): Promise<ApplyResult | 'web'> {
    try {
      const view = await this.get(item.id, context);
      if (!this.options.current(context) || this.comparison !== item) return { status: 'unknown' };
      if (comparisonKey(item) !== comparisonKey(comparisonOf(view, context))) return { status: 'conflict' };
      const terminal = terminalResult(view);
      if (terminal) { this.recordResult(view); return terminal; }
      const approval = this.options.approvals.issue('apply_document_change', input, context, item.contentHash, item.baseRevisionId);
      const raw = await this.options.registry().executeUser('apply_document_change', input, context, approval);
      if (!this.options.current(context) || this.comparison !== item) return { status: 'unknown' };
      const result = structured(raw);
      if (result.changeId !== item.id) return { status: 'unknown' };
      if (result.outcome === 'approval_required') {
        if (webLink(context.scope.source.serverId, string(result.approvalUrl, 2048)) !== item.previewUrl) return { status: 'unknown' };
        return 'web';
      }
      if (result.outcome === 'stale') return { status: 'conflict' };
      if (result.outcome !== 'applied') return { status: 'unknown' };
      this.recordResult(result);
      return applied(result.revisionId);
    } catch { return this.options.denied() ? { status: 'forbidden' } : this.recover(item, context); }
  }
  private async recover(item: WikiComparison, context: ToolContext): Promise<ApplyResult> {
    if (!this.options.current(context) || this.comparison !== item) return { status: 'unknown' };
    try {
      const view = await this.get(item.id, context);
      this.recordResult(view);
      return terminalResult(view) ?? { status: 'unknown' };
    } catch { return { status: 'unknown' }; }
  }
  private async get(id: string, context: ToolContext): Promise<Record<string, unknown>> {
    return structured(await this.options.registry().executeUser('get_document_change', { changeId: id }, { ...context, actor: 'user' }));
  }
  get needsReview(): boolean {
    return !!this.comparison && !['APPLIED', 'STALE', 'REJECTED', 'EXPIRED'].includes(this.verifiedStatus ?? this.comparison.status);
  }
  contextNote(): string {
    const item = this.comparison;
    if (!item) return '';
    return '앱에서 마지막으로 확인한 변경안 정보 ' + JSON.stringify({ changeId: item.id, status: this.verifiedStatus ?? item.status }) +
      '\n등록 여부는 get_document_change로 재확인한다. 이 정보는 승인 권한을 부여하지 않는다.\n\n사용자 입력\n';
  }
  private recordResult(view: Record<string, unknown>): void {
    const item = this.comparison;
    if (!item || (view.changeId ?? view.id) !== item.id) return;
    const status = view.outcome === 'applied' ? 'APPLIED' : view.status;
    if (typeof status === 'string' && /^[A-Z_]{1,20}$/.test(status)) this.verifiedStatus = status;
    const id = view.resultDocumentId ?? view.documentId;
    if (id != null) this.resultDocumentId = positiveId(id);
  }
  async confirmWeb(): Promise<void> {
    const pending = this.pending;
    if (!pending || this.applying) return;
    if (!this.options.current(pending.context)) { this.clear(); return; }
    this.applying = true;
    try {
      const view = await this.get(pending.item.id, pending.context);
      if (this.pending !== pending || !this.options.current(pending.context)) return;
      if (view.status === 'PENDING') { this.options.notice('아직 웹 승인이 없습니다. 같은 변경안을 승인한 뒤 확인하세요.'); return; }
      const result = await this.apply(pending.item, pending.context, pending.input);
      if (result === 'web') return;
      pending.resolve(result); this.pending = null; this.awaitingWeb = false;
      this.options.notice(result.status === 'applied' ? '판 생성 결과를 확인했습니다. 정사 반영은 웹에서 확인하세요.' : '변경 상태를 다시 확인하세요.');
    } finally { this.applying = false; this.options.changed(); }
  }
  async check(): Promise<void> {
    if (!this.comparison) return;
    const context = this.options.context();
    const view = await this.get(this.comparison.id, context);
    if (!this.options.current(context)) return;
    const result = terminalResult(view); this.recordResult(view);
    const label: Record<string, string> = { PENDING: '승인 대기', APPROVED: '웹 승인 완료', REJECTED: '거절', STALE: '기준 판 충돌', EXPIRED: '만료' };
    this.options.notice(result?.status === 'applied' ? `등록 완료. 실제 판: ${result.revisionId}. ${result.canonResult}` : `변경안 상태: ${label[String(view.status)] ?? '확인 불가'}`);
    this.options.changed();
  }
  async revise(): Promise<void> {
    const item = this.comparison;
    if (!item) return;
    this.clear();
    this.draft = { documentId: item.documentId, baseRevisionId: item.documentId ? item.baseRevisionId : null,
      title: item.after.title, body: item.after.body, syntaxVersion: item.syntaxVersion };
    if (item.documentId) await this.editTarget(item.documentId);
    if (this.draft) this.draft = { ...this.draft, title: item.after.title, syntaxVersion: item.syntaxVersion };
    this.options.changed();
  }
  async openPreview(): Promise<void> {
    if (this.comparison) await this.options.open(webLink(this.options.context().scope.source.serverId, this.comparison.previewUrl));
  }
  async openResult(): Promise<void> {
    if (this.resultDocumentId) {
      const source = this.options.context().scope.source;
      await this.options.open(webLink(source.serverId, `/wiki/${source.viewId}/document/${this.resultDocumentId}`));
    }
  }
}

function comparisonKey(item: Comparison): string {
  return JSON.stringify([item.id, item.contentHash, item.baseRevisionId, item.before, item.after, item.validation, item.canonImpact]);
}
function comparisonOf(view: Record<string, unknown>, context: ToolContext): WikiComparison {
  if (String(view.wikiId) !== context.scope.source.viewId || !/^[a-f0-9]{64}$/.test(String(view.changeHash))) throw new Error('현재 변경안을 확인할 수 없습니다.');
  const before = view.before == null ? { title: '(새 문서)', content: '' } : record(view.before);
  const after = view.after == null ? { title: '(문서 보관)', content: '' } : record(view.after);
  return { id: string(view.id, 128), contentHash: String(view.changeHash), baseRevisionId: view.baseRevisionId == null ? '새 문서' : positiveId(view.baseRevisionId),
    before: { title: String(before.title), body: String(before.content) }, after: { title: String(after.title), body: String(after.content) },
    validation: validationText(view.validationResult),
    canonImpact: view.kind === 'ARCHIVE' ? '문서를 보관합니다. 정사와 참조 영향은 전체 미리보기에서 확인하세요.' : '새 판을 만듭니다. 정사 반영과 심의 결과는 위키림 웹에서 확인하세요.',
    wikiId: positiveId(view.wikiId), documentId: view.documentId == null ? null : positiveId(view.documentId),
    syntaxVersion: Number(after.syntaxVersion ?? before.syntaxVersion ?? 3),
    status: string(view.status, 20), previewUrl: webLink(context.scope.source.serverId, string(view.previewUrl, 2048)) };
}
function validationText(value: unknown): readonly string[] {
  const result = record(value);
  const rows = [...(Array.isArray(result.diagnostics) ? result.diagnostics : []), ...(Array.isArray(result.warnings) ? result.warnings : [])];
  return [result.valid === true ? '문법 구조 검사 통과' : '문법 검사 결과를 전체 미리보기에서 확인하세요.',
    ...rows.slice(0, 100).map((row) => typeof row === 'string' ? row : string(record(row).message, 4000)),
    '참조와 최종 렌더링은 전체 미리보기에서 확인하세요.'];
}
function terminalResult(view: Record<string, unknown>): ApplyResult | null {
  if (view.status === 'APPLIED') return applied(view.resultRevisionId);
  if (view.status === 'STALE' || view.status === 'EXPIRED') return { status: 'conflict' };
  if (view.status === 'REJECTED') return { status: 'forbidden' };
  return null;
}
function applied(revision: unknown): ApplyResult {
  return { status: 'applied', revisionId: revision == null ? '없음 (문서 보관)' : positiveId(revision), canonResult: '정사 반영과 심의 결과는 위키림 웹에서 확인하세요.' };
}
