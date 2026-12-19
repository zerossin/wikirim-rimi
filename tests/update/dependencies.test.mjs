import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, access, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { packageRoot, copyProductionDependencies } from '../../scripts/packaging/common/dependencies.mjs';

async function pkg(path, value) {
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'package.json'), JSON.stringify(value));
  await writeFile(join(path, 'index.cjs'), `module.exports = ${JSON.stringify(value.version)};`);
}

test('현재 MCP SDK의 package.json 재지정과 기본 진입점 부재에도 실제 루트를 찾는다', async () => {
  const require = createRequire(resolve('packages/core/package.json'));
  assert.match(require.resolve('@modelcontextprotocol/sdk/package.json'), /dist[/\\]cjs[/\\]package\.json$/);
  const source = await packageRoot('@modelcontextprotocol/sdk', require);
  const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  assert.equal(manifest.name, '@modelcontextprotocol/sdk');
  assert.equal(manifest.version, '1.32.2');
  await access(join(source, 'dist/esm/client/index.js'));
});

test('exports가 manifest를 숨겨도 루트를 찾고 중첩 버전·peer·optional 설치 배치를 유지한다', async t => {
  const root = await mkdtemp(join(tmpdir(), 'companion-dependencies-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'project');
  const core = join(source, 'packages/core');
  const stage = join(root, 'stage');
  const target = join(stage, 'node_modules/@fixture/core');
  await pkg(core, { name: '@fixture/core', version: '1.0.0', dependencies: { hidden: '1.0.0', shared: '2.0.0' } });
  await pkg(join(source, 'node_modules/hidden'), { name: 'hidden', version: '1.0.0', license: 'MIT', exports: { '.': './index.cjs' },
    dependencies: { shared: '1.0.0' }, peerDependencies: { peer: '*' }, optionalDependencies: { absent: '*' } });
  await pkg(join(source, 'node_modules/shared'), { name: 'shared', version: '1.0.0', license: 'MIT', main: 'index.cjs' });
  await pkg(join(core, 'node_modules/shared'), { name: 'shared', version: '2.0.0', license: 'MIT', main: 'index.cjs' });
  await pkg(join(source, 'node_modules/peer'), { name: 'peer', version: '3.0.0', license: 'MIT', main: 'index.cjs' });
  const require = createRequire(join(core, 'package.json'));
  assert.throws(() => require.resolve('hidden/package.json'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  const notices = await copyProductionDependencies({ projectRoot: source, sourceRoot: core, targetRoot: target, stage });
  const fromCore = createRequire(join(target, 'package.json'));
  const fromHidden = createRequire(join(stage, 'node_modules/hidden/package.json'));
  assert.equal(fromCore('shared'), '2.0.0');
  assert.equal(fromHidden('shared'), '1.0.0');
  assert.equal(fromHidden('peer'), '3.0.0');
  assert.equal(fromCore('hidden'), '1.0.0');
  assert.equal(notices.length, 4);
  await assert.rejects(access(join(stage, 'node_modules/absent')));
});

test('다른 체크아웃의 설치로 연결된 node_modules도 같은 설치 트리로 보고 동봉한다', async t => {
  const root = await mkdtemp(join(tmpdir(), 'companion-linked-dependencies-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installed = join(root, 'main');
  const project = join(root, 'check');
  const stage = join(root, 'stage');
  const target = join(stage, 'node_modules/@fixture/core');
  await pkg(join(installed, 'node_modules/shared'), { name: 'shared', version: '1.0.0', license: 'MIT', main: 'index.cjs' });
  await pkg(join(project, 'packages/core'), { name: '@fixture/core', version: '1.0.0', dependencies: { shared: '1.0.0' } });
  await symlink(join(installed, 'node_modules'), join(project, 'node_modules'), 'junction');
  await copyProductionDependencies({ projectRoot: project, sourceRoot: join(project, 'packages/core'), targetRoot: target, stage });
  assert.equal(createRequire(join(target, 'package.json'))('shared'), '1.0.0');
  await access(join(stage, 'node_modules/shared/package.json'));
});

test('현재 코어의 production 의존성을 복사한 뒤 SDK·AJV·React의 실제 진입점을 로드한다', async t => {
  const stage = await mkdtemp(join(tmpdir(), 'companion-current-dependencies-'));
  t.after(() => rm(stage, { recursive: true, force: true }));
  const target = join(stage, 'node_modules/@companion/core');
  const notices = await copyProductionDependencies({ projectRoot: resolve('.'), sourceRoot: resolve('packages/core'), targetRoot: target, stage });
  const require = createRequire(join(target, 'package.json'));
  assert.equal(typeof require('@modelcontextprotocol/sdk/client').Client, 'function');
  assert.equal(typeof require('ajv'), 'function');
  assert.equal(typeof require('react').createElement, 'function');
  for (const name of ['@modelcontextprotocol/sdk', 'ajv', 'react', 'electron-updater']) assert.ok(notices.some(item => item.name === name));
});
