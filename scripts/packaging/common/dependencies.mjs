import { cp, mkdir, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative, isAbsolute } from 'node:path';
import { json } from './util.mjs';
import { excludedNames, excludedExts } from 'app-builder-lib/out/fileMatcher.js';

const ignoredNames = new Set(['node_modules', ...excludedNames.split(',')]);
const ignoredExtensions = excludedExts.split(',');

function packagedFile(source, path) {
  const parts = path.slice(source.length).split(/[\\/]/);
  if (parts.some(part => ignoredNames.has(part) || part.startsWith('._'))) return false;
  return !ignoredExtensions.some(extension => path.endsWith(`.${extension}`));
}

// exports의 ./package.json은 루트 manifest를 가리킨다는 계약이 없다.
export async function packageRoot(name, require) {
  for (const directory of require.resolve.paths(name) ?? []) {
    const candidate = join(directory, name);
    try {
      const manifest = await json(join(candidate, 'package.json'));
      if (manifest.name !== name) throw new Error(`패키지 이름 불일치: ${name}`);
      return await realpath(candidate);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const error = new Error(`설치된 패키지를 찾지 못했습니다: ${name}`);
  error.code = 'MODULE_NOT_FOUND';
  throw error;
}

function childPath(root, path) {
  const child = relative(root, path);
  return child && !isAbsolute(child) && child !== '..' && !child.startsWith('..\\') && !child.startsWith('../') ? child : undefined;
}

function targetPath(source, locations) {
  // workspace와 중첩 node_modules의 실제 배치를 유지한다. 서로 다른 버전을 합치지 않는다.
  const parents = [...locations].sort(([a], [b]) => b.length - a.length);
  for (const [parent, target] of parents) {
    const child = childPath(parent, source);
    if (child?.replaceAll('\\', '/').startsWith('node_modules/')) return join(target, child);
  }
  throw new Error('프로젝트 설치 트리 밖의 의존성은 동봉할 수 없습니다.');
}

async function visit(name, require, state, optional = false) {
  let source;
  try { source = await packageRoot(name, require); }
  catch (error) { if (optional && error.code === 'MODULE_NOT_FOUND') return; throw error; }
  if (state.copied.has(source)) return;
  const pkg = await json(join(source, 'package.json'));
  if (!pkg.license) throw new Error(`라이선스 선언 누락: ${name}`);
  const target = targetPath(source, state.locations);
  state.copied.add(source);
  state.locations.set(source, target);
  await mkdir(target, { recursive: true });
  await cp(source, target, { recursive: true, filter: path => packagedFile(source, path) });
  state.notices.push({ name, version: pkg.version, license: pkg.license });
  await children(pkg, createRequire(join(source, 'package.json')), state);
}

async function children(pkg, require, state) {
  const names = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.optionalDependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})]);
  for (const name of names) {
    const optional = Object.hasOwn(pkg.optionalDependencies ?? {}, name) || Boolean(pkg.peerDependenciesMeta?.[name]?.optional);
    await visit(name, require, state, optional);
  }
}

export async function copyProductionDependencies({ projectRoot, sourceRoot, targetRoot, stage, bundled = [] }) {
  const project = await realpath(projectRoot);
  const source = await realpath(sourceRoot);
  const state = { locations: new Map([[project, stage], [source, targetRoot]]), copied: new Set(), notices: [] };
  // node_modules가 다른 체크아웃의 설치로 연결돼 있어도 그 실제 위치는 같은 설치 트리다.
  for (const [root, target] of [[project, stage], [source, targetRoot]]) {
    const installed = await realpath(join(root, 'node_modules')).catch(() => undefined);
    if (installed && dirname(installed) !== root) state.locations.set(dirname(installed), target);
  }
  const manifest = await json(join(source, 'package.json'));
  for (const name of bundled) delete manifest.dependencies[name];
  await children(manifest, createRequire(join(source, 'package.json')), state);
  return state.notices;
}
