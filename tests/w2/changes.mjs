import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';

// 공개 변경 계약을 시험하는 작은 합성 장부다. 서버 구현·DB·사용자 자료를 가져오지 않는다.
const snapshot = ({ title, content, syntaxVersion }) => ({ title, content, syntaxVersion });

export function createChangeFixture(state, origin) {
  state.documents = new Map(); state.revisions = new Map();
  const revertRequests = new Map(); let nextRevision = 99; let nextDocument = 10;
  function record(document) {
    state.documents.set(document.documentId, structuredClone(document));
    state.revisions.set(document.revisionId, structuredClone(document));
  }
  record({ wikiId: 1, documentId: 1, revisionId: 11, title: '합성 주인공', content: '합성 편집 원문', syntaxVersion: 2, archived: false });
  record({ wikiId: 1, documentId: 2, revisionId: 12, title: '비정사 후보', content: '비정사 전용 가정입니다.', syntaxVersion: 3, archived: false });
  function current(id) {
    const document = state.documents.get(id);
    assert.ok(document && !document.archived, '현재 편집할 합성 문서가 없습니다.');
    return document;
  }
  function source(args) {
    const document = current(args.documentId); assert.equal(args.wikiId, document.wikiId);
    return { wikiId: document.wikiId, documentId: document.documentId, revisionId: document.revisionId, ...snapshot(document) };
  }
  function save(value) {
    const id = randomUUID();
    const view = { id, clientName: '합성 클라이언트', ...value, status: 'PENDING', baseRevisionNumber: value.before ? 1 : null, diff: [],
      validationResult: { valid: true, warnings: ['최종 렌더링은 웹에서 확인하세요.'] },
      changeHash: createHash('sha256').update(JSON.stringify([id, value])).digest('hex'),
      expiresAt: new Date(Date.now() + 86400000).toISOString(), previewUrl: `${origin()}/wiki/${value.wikiId}/changes/${id}`,
      resultDocumentId: null, resultRevisionId: null };
    state.views.set(id, view); return view;
  }
  function propose(args) {
    const before = args.kind === 'UPDATE' ? current(args.documentId) : null;
    if (before) assert.equal(args.baseRevisionId, before.revisionId, '현재 기준 판이 필요합니다.');
    return save({ kind: args.kind, wikiId: args.wikiId, documentId: args.documentId ?? null, baseRevisionId: args.baseRevisionId ?? null,
      before: before ? snapshot(before) : null, after: { title: args.title, content: `${args.content}\n서버 정규화`, syntaxVersion: args.syntaxVersion } });
  }
  function revert(args) {
    assert.ok(Number.isSafeInteger(args.baseRevisionId) && args.baseRevisionId > 0, '현재 기준 판이 필요합니다.');
    assert.ok(typeof args.requestId === 'string' && args.requestId.trim(), '되돌리기 requestId가 필요합니다.');
    const replay = revertRequests.get(args.requestId);
    if (replay) { assert.deepEqual(args, replay.input, '같은 요청의 되돌리기 입력이 바뀌었습니다.'); return replay.view; }
    const original = state.views.get(args.changeId);
    assert.ok(original?.status === 'APPLIED' && original.resultRevisionId != null, '새 판이 적용된 변경안만 되돌릴 수 있습니다.');
    assert.equal(args.baseRevisionId, original.resultRevisionId, '적용 뒤 바뀐 문서는 자동으로 되돌릴 수 없습니다.');
    const document = current(original.resultDocumentId);
    assert.equal(document.revisionId, args.baseRevisionId, '현재 기준 판이 바뀌었습니다.');
    const kind = original.kind === 'CREATE' ? 'ARCHIVE' : 'RESTORE';
    const view = save({ kind, wikiId: original.wikiId, documentId: document.documentId, baseRevisionId: args.baseRevisionId,
      before: snapshot(document), after: kind === 'ARCHIVE' ? null : snapshot(state.revisions.get(original.baseRevisionId)) });
    revertRequests.set(args.requestId, { input: structuredClone(args), view }); return view;
  }
  function get(id) {
    const view = state.views.get(id); assert.ok(view, '합성 변경안이 없습니다.'); return view;
  }
  function apply(args) {
    const view = get(args.changeId);
    assert.equal(args.approvedHash, view.changeHash, '표시한 변경안 해시가 다릅니다.');
    const result = () => ({ outcome: 'applied', changeId: view.id, documentId: view.resultDocumentId, revisionId: view.resultRevisionId });
    if (view.status === 'APPLIED') return result();
    if (view.documentId != null && current(view.documentId).revisionId !== view.baseRevisionId) {
      view.status = 'STALE'; return { outcome: 'stale', changeId: view.id };
    }
    if (view.status === 'PENDING') return { outcome: 'approval_required', changeId: view.id, approvalUrl: view.previewUrl };
    assert.equal(view.status, 'APPROVED', '이 변경안의 새 승인이 필요합니다.');
    const documentId = view.documentId ?? nextDocument++;
    if (view.kind === 'ARCHIVE') state.documents.set(documentId, { ...current(documentId), archived: true });
    else {
      view.resultRevisionId = nextRevision++;
      record({ wikiId: view.wikiId, documentId, revisionId: view.resultRevisionId, ...view.after, archived: false });
    }
    view.status = 'APPLIED'; view.resultDocumentId = documentId; return result();
  }
  return { source, propose, revert, get, apply };
}
