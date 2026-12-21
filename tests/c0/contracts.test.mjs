import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

test('위키림 없는 소비자가 일곱 계약과 세 공개 진입점을 타입 검사한다', () => {
  const config = ts.readConfigFile('tsconfig.json', ts.sys.readFile);
  assert.equal(config.error, undefined);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, process.cwd());
  const program = ts.createProgram(['tests/c0/consumer.ts'], { ...parsed.options, noEmit: true });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  assert.equal(diagnostics.length, 0, ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCurrentDirectory: ts.sys.getCurrentDirectory, getCanonicalFileName: (file) => file, getNewLine: () => '\n',
  }));
});

test('빌드한 세 진입점은 Node에서 로드되고 내부 진입점은 차단된다', async () => {
  for (const entry of ['@companion/core', '@companion/core/electron', '@companion/core/react']) {
    const exports = Object.keys(await import(entry)).sort();
    const expected = {
      '@companion/core': ['ApprovalLedger', 'McpConnection', 'OAuthConnection', 'SyncRequestError', 'abortable', 'createCodexProvider', 'createToolRegistry', 'inferOnDevice', 'installationId', 'openLocalToolHost', 'openLocalToolStore', 'openSqliteMemoryStore', 'openSqliteRetrievalService', 'openSqliteSyncEngine', 'planCatalog', 'renewPlan', 'responseBody', 'revokePlan', 'runLocalMcpClient', 'runLocalMcpServer', 'signInPlan'],
      '@companion/core/electron': ['UpdateController', 'bindCompanionUpdates', 'companionCsp', 'createCompanionSecretStore', 'createCompanionWindow', 'createUpdateController'],
      '@companion/core/react': ['CompanionView', 'ComparisonView', 'MemoryView', 'PromptCards', 'RimiComposer', 'RimiHeader', 'RimiMemory', 'RimiMessage', 'RimiModelPicker', 'RimiOutgoing', 'RimiPending', 'companionStyles', 'rimiStyles', 'useRimiRun'],
    };
    assert.deepEqual(exports, expected[entry]);
  }
  await assert.rejects(import('@companion/core/src/contracts/common.js'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  await assert.rejects(import('@companion/core/src/retrieval/index.js'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
});

test('lockfile의 외부 의존성은 버전과 무결성이 고정된다', () => {
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  assert.equal(lock.lockfileVersion, 3);
  let external = 0;
  for (const [path, value] of Object.entries(lock.packages)) {
    if (!path.includes('node_modules/') || value.link) continue;
    assert.match(value.version, /^\d+\.\d+\.\d+/);
    assert.match(value.resolved, /^https:\/\/registry\.npmjs\.org\//);
    assert.match(value.integrity, /^sha512-/);
    external++;
  }
  assert.ok(external > 0);
});
