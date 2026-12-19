module.exports = {
  forbidden: [
    { name: 'no-cycles', severity: 'warn', from: {}, to: { circular: true } },
    { name: 'core-no-apps', severity: 'warn', from: { path: '^packages/core/' }, to: { path: '^(apps/|@companion/(?!core(?:/|$)))' } },
    { name: 'apps-public-core-only', severity: 'warn', from: { path: '^apps/' }, to: {
      path: '^packages/core/',
      dependencyTypesNot: ['aliased'],
    } },
    { name: 'apps-no-core-internals', severity: 'warn', from: { path: '^apps/' }, to: {
      path: '^packages/core/', pathNot: '^packages/core/src/(index|electron/index|react/index)\\.ts$',
    } },
    { name: 'no-unresolved', severity: 'warn', from: {}, to: { couldNotResolve: true } },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(^|/)(node_modules|dist|out|release)/' },
    tsPreCompilationDeps: true,
    // 공유 node_modules 의 워크스페이스 링크 실제 경로는 설치한 폴더다. 링크 경로로 두어 다른 작업 폴더에서도 분석한다.
    preserveSymlinks: true,
    tsConfig: { fileName: 'tsconfig.json' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['types', 'import', 'node', 'default'],
    },
  },
};
