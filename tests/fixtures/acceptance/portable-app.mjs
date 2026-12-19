// 위키림 서버·도메인·내부 코어 경로를 사용하지 않는 두 번째 앱의 합성 자료다.
const sourceScope = { serverId: 'synthetic-observatory', accountId: 'synthetic-reader', rootId: 'sky', viewId: 'atlas' };
const reference = (documentId) => ({ scope: sourceScope, documentId, revisionId: 'edition-one', version: 'synthetic-v1', sourceViewId: 'atlas' });
const documents = [
  { source: reference('harbor'), title: '바람항', aliases: ['푸른 쉼터'], isEffectiveCanon: true,
    body: '바람항의 등대는 겨울밤에도 남색 불을 켠다.', outgoingLinks: [{ label: '등대지기', target: reference('keeper') }] },
  { source: reference('keeper'), title: '리오', aliases: ['등대지기'], isEffectiveCanon: true,
    body: '리오는 바람항에서 불빛을 지키며 유리 종을 수리한다.', outgoingLinks: [] },
  { source: reference('rumor'), title: '꺼진 등대', aliases: [], isEffectiveCanon: false,
    body: '등대가 꺼졌다는 소문은 채택되지 않은 가정이다.', outgoingLinks: [] },
].map((document) => ({ ...document, syntaxVersion: 'plain-text' }));

export function portableApp() {
  const adapter = { id: 'synthetic-atlas', listScopes: async () => [sourceScope],
    getManifest: async (scope, _etag, options) => {
      options?.signal?.throwIfAborted();
      await options?.onListed?.(documents.map((document) => document.source));
      return { status: 'complete', scope, etag: 'synthetic-etag', cursor: 'synthetic-cursor', entries: documents, metadata: {} };
    },
    getDocument: async (source) => structuredClone(documents.find((document) => document.source.documentId === source.documentId)),
  };
  return { id: 'synthetic-atlas', name: '합성 별지도', instructions: '자료의 판과 출처를 보존한다.', sources: [adapter], tools: [], screens: [],
    modes: [{ id: 'study', name: '관측 기록', instructions: '정사 자료를 읽는다.', canonOnly: true, allowDocumentChanges: false }],
    scope: { source: sourceScope, conversationId: 'synthetic-observation', branchId: 'main', modeId: 'study' },
  };
}
