import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { build as bundle } from 'esbuild';
import { copyProductionDependencies } from './common/dependencies.mjs';
import { loadConfig } from './common/config.mjs';
import { checkNotices, inspectAsar } from './common/electron.mjs';
import { main } from './common/contract.mjs';
import { json, repoRoot, run, isMain } from '../codex/common.mjs';

// Companion 고유부다. 공용 계약(common/)은 이 파일의 hooks로만 프로젝트 동작을 부른다.
// 값은 release.config.json 하나가 소유하고, 이 파일은 위키림 앱 배치와 Codex 런타임만 안다.
const config = await loadConfig(join(repoRoot, 'release.config.json'));

export async function stageApp(stage, app, target, version, mainSource) {
  await mkdir(stage, { recursive: false });
  for (const name of ['index.html', 'style.css']) await cp(join(repoRoot, 'apps/wikirim/packaging', name), join(stage, name));
  await bundle({ stdin: { contents: mainSource ?? await readFile(join(repoRoot, 'apps/wikirim/packaging/main.mjs'), 'utf8'),
    resolveDir: join(repoRoot, 'apps/wikirim/packaging'), sourcefile: 'main.mjs' }, outfile: join(stage, 'main.mjs'),
    bundle: true, platform: 'node', format: 'esm', packages: 'external', external: ['@companion/core', '@companion/core/*', 'electron'] });
  for (const name of ['renderer', 'preload.cjs', 'mcp.mjs']) await cp(join(repoRoot, 'apps/wikirim/dist', name), join(stage, name), { recursive: true });
  const core = await json(join(repoRoot, 'packages/core/package.json'));
  // The renderer already bundles its browser dependencies and their notices.
  const bundled = ['three', 'lucide-react', 'react', 'react-markdown', 'remark-gfm'];
  for (const name of bundled) delete core.dependencies[name];
  delete core.exports['./react'];
  const corePath = join(stage, 'node_modules/@companion/core');
  await mkdir(corePath, { recursive: true });
  await writeFile(join(corePath, 'package.json'), JSON.stringify(core));
  await cp(join(repoRoot, 'packages/core/dist'), join(corePath, 'dist'), { recursive: true,
    filter: path => path !== join(repoRoot, 'packages/core/dist/react') && !/\.(?:map|ts)$/.test(path) });
  const notices = await copyProductionDependencies({ projectRoot: repoRoot, sourceRoot: join(repoRoot, 'packages/core'), targetRoot: corePath, stage, bundled });
  await writeFile(join(stage, 'release.json'), JSON.stringify(app));
  await writeFile(join(stage, 'package.json'), JSON.stringify({ name: 'companion-wikirim', version,
    type: 'module', main: 'main.mjs', description: '리미 데스크톱', author: 'Rimi Desktop contributors',
    dependencies: { '@companion/core': core.version } }));
  return notices;
}

export async function inspectPackage({ resources, stage, runtime }) {
  const asar = await inspectAsar({ resources, stage });
  await checkNotices(resources);
  return { ...asar, runtimeFiles: 0 };
}

async function prepare() {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  if (process.platform === 'win32') await run('cmd.exe', ['/d', '/s', '/c', 'npm run build'], { cwd: repoRoot });
  else await run(npm, ['run', 'build'], { cwd: repoRoot });
  await run(process.execPath, [join(repoRoot, 'apps/wikirim/build.mjs')], { cwd: repoRoot,
    env: { ...process.env, NODE_OPTIONS: `--import=${new URL('../workspace-hooks.mjs', import.meta.url).href}` } });
  return {};
}

const project = { root: repoRoot, config, hooks: {
  prepare,
  stage: ({ stage, app, target, version }) => stageApp(stage, app, target, version),
  inspect: inspectPackage,
  extra: () => ({ runtimeVersion: config.electron.version }),
} };

if (isMain(import.meta.url)) await main(project, process.argv.slice(2));
