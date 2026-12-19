import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDependencies } from './ensure-dependencies.mjs';

const toolRoot = fileURLToPath(new URL('../', import.meta.url));

function testFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    return entry.isDirectory() ? testFiles(path) : path.endsWith('.test.mjs') ? [path] : [];
  });
}

export function selectTests(files, changed, modules = [], extra = {}) {
  const global = /^(package(?:-lock)?\.json|tsconfig.*\.json|scripts\/run-tests\.mjs)$/;
  if (changed.some((path) => global.test(path))) return files;
  function targets(source, dependency) {
    if (!dependency.couldNotResolve || !dependency.module.startsWith('.')) return [dependency.resolved];
    const path = posix.normalize(posix.join(posix.dirname(source), dependency.module));
    const stem = path.replace(/\.[cm]?[jt]sx?$/, '');
    return [path, ...['.ts', '.tsx', '.js', '.mjs', '.cjs', '/index.ts', '/index.js'].map((suffix) => stem + suffix)];
  }
  const graph = new Map(modules.map((item) => [item.source, item.dependencies.flatMap((dep) => targets(item.source, dep))]));
  function touches(file, visited = new Set()) {
    if (changed.includes(file)) return true;
    if (visited.has(file)) return false;
    visited.add(file);
    return (graph.get(file) ?? []).some((dependency) => touches(dependency, visited));
  }
  const matches = (pattern, path) => pattern.endsWith('/**') ? path.startsWith(pattern.slice(0, -2)) : pattern === path;
  return files.filter((test) => touches(test) || (extra[test] ?? []).some((pattern) => changed.some((path) => matches(pattern, path))));
}

function git(args) {
  const result = spawnSync('git', ['-C', process.cwd(), ...args], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.split('\0').filter(Boolean);
}

// 시험이 띄우는 모든 Node 프로세스가 워크스페이스 패키지를 이 저장소에서 풀게 한다(scripts/workspace-hooks.mjs).
const hooks = `--import=${new URL('./workspace-hooks.mjs', import.meta.url).href}`;
const testEnv = { ...process.env, NODE_OPTIONS: [process.env.NODE_OPTIONS, hooks].filter(Boolean).join(' ') };

function run(args, started) {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit', env: testEnv, timeout: Math.max(1, 900_000 - (Date.now() - started)) });
  if (result.error || result.status !== 0) throw new Error(result.error?.message || `시험 명령 실패: ${result.status}`);
}

async function main() {
  const started = Date.now();
  await ensureDependencies(toolRoot, started + 900_000);
  let files = testFiles('tests');
  const requested = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
  if (requested.length) files = files.filter((file) => requested.includes(file));
  if (process.argv.includes('--changed')) {
    const base = process.env.GOVERNANCE_TEST_BASE;
    if (!base) throw new Error('GOVERNANCE_TEST_BASE에 비교할 커밋을 지정하세요.');
    git(['rev-parse', '--verify', `${base}^{commit}`]);
    const changed = [...git(['diff', '--name-only', '-z', base, '--']), ...git(['ls-files', '--others', '--exclude-standard', '-z'])];
    const result = spawnSync(process.execPath, [resolve(toolRoot, 'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs'),
      'packages', 'apps', 'scripts', 'tests', '--config', 'dependency-cruiser.config.cjs', '--output-type', 'json'],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 60_000 });
    if (result.error || result.status !== 0) throw new Error(result.error?.message || result.stderr);
    const graph = JSON.parse(result.stdout);
    const extra = JSON.parse(readFileSync('scripts/test-dependencies.json', 'utf8'));
    files = selectTests(files, changed, graph.modules, extra);
    console.log(`변경 관련 시험: ${files.length}개 파일`);
  }
  if (!files.length) { console.log('실행할 관련 시험 없음'); return; }
  console.log(files.join('\n'));
  run([resolve(toolRoot, 'node_modules/typescript/bin/tsc'), '-p', 'packages/core/tsconfig.json'], started);
  run(['--test', ...files], started);
  console.log(`시험 시간: ${((Date.now() - started) / 1000).toFixed(2)}초 / 900초`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
