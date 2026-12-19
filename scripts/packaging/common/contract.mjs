import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { adapter as electron } from './electron.mjs';
import { validateFeed } from './config.mjs';
import { artifactManifest, sourceIdentity, verifyArtifacts } from './artifacts.mjs';
import { cliError, json, options, run } from './util.mjs';

// 공용 빌드 계약: plan(계획, 변경 없음) -> build(로컬 산출물) -> publish(초안 게시).
// 프로젝트 고유 동작은 project.hooks({ prepare, stage, inspect, extra })로만 들어온다.
const adapters = { electron };

async function resolvePlan({ root, config }, args) {
  const adapter = adapters[config.adapter];
  const os = adapter.platforms[args.os];
  const arch = args.arch ?? 'x64';
  if (os !== process.platform || !config.targets[os]?.includes(arch)) throw new Error('대상 OS의 로컬 실행기를 사용해 주세요.');
  const version = args.version ?? (await json(join(root, config.version))).version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('정식 세 자리 버전이 필요합니다.');
  const target = `${os}-${arch}`;
  const base = resolve(root, args.out ?? `release/${version}/${target}`);
  return { adapter, os, arch, version, target, base, stage: join(base, 'stage'), output: join(base, 'artifacts') };
}

function releaseApp(config, args, identity) {
  const app = { ...config.app, ...identity };
  if (args['test-feed']) {
    app.testId = args['test-id'] ?? identity.source.slice(0, 12);
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(app.testId)) throw new Error('합성 시험 식별자가 잘못됐습니다.');
  }
  app.updateFeed = validateFeed(args.feed ?? app.updateFeed, Boolean(args['test-feed']));
  return app;
}

// 게시 자격증명은 빌드 프로세스와 그 자식에 전달하지 않는다.
export function dropSecrets(config, env = process.env) {
  for (const name of config.publish.secrets) delete env[name];
}

function missingSecrets(config, env) {
  return config.publish.secrets.filter(name => !env[name]);
}

export async function plan(project, args, env = process.env) {
  const { root, config } = project;
  const resolved = await resolvePlan(project, args);
  const clean = !(await run('git', ['-C', root, 'status', '--porcelain'])).stdout.trim();
  const source = (await run('git', ['-C', root, 'rev-parse', 'HEAD'])).stdout.trim();
  releaseApp(config, args, { source });
  const missing = missingSecrets(config, env);
  const result = { 단계: 'plan', 어댑터: config.adapter, 대상: resolved.target, 버전: resolved.version, 출력: resolved.base,
    소스: source, 깨끗한소스: clean, 실행순서: ['plan', 'build', 'publish'],
    게시: { 필요한비밀값: config.publish.secrets, 준비됨: missing.length === 0 } };
  console.log(JSON.stringify(result));
  return result;
}

async function build(project, args) {
  const { root, config, hooks } = project;
  dropSecrets(config);
  const resolved = await resolvePlan(project, args);
  const identity = await sourceIdentity(root);
  const app = releaseApp(config, args, identity);
  const { os, arch, version, target, base, stage, output } = resolved;
  await mkdir(base, { recursive: true });
  // 기존 결과를 덮어쓰지 않는다. 재실행은 새 --out 위치를 사용한다.
  const { runtime } = await hooks.prepare({ target });
  const notices = await hooks.stage({ stage, app, target, version });
  await resolved.adapter.build(config, { os, root, app, stage, output, runtime, version, arch, feed: app.updateFeed });
  const resources = join(output, resolved.adapter.unpackedResources(os, arch, app.productName));
  const inspection = await hooks.inspect({ resources, stage, runtime });
  const artifacts = await artifactManifest(output, resolved.adapter.isArtifact);
  if (JSON.stringify(await sourceIdentity(root)) !== JSON.stringify(identity)) throw new Error('빌드 중 소스 커밋이 바뀌었습니다.');
  const manifest = { version, target, ...identity, testFeed: Boolean(args['test-feed']), feed: app.updateFeed, dirty: false,
    inspection, ...hooks.extra(), licenses: notices, artifacts };
  await writeFile(join(base, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(JSON.stringify({ 결과: '패키지 검사 완료', 대상: target, 버전: version, ...inspection, 명세: join(base, 'manifest.json') }));
  return manifest;
}

async function readManifests(config, dirs) {
  const manifests = [];
  for (const dir of dirs) {
    const base = resolve(dir);
    const manifest = await json(join(base, 'manifest.json'));
    if (manifest.testFeed || manifest.dirty) throw new Error(`시험용·dirty 빌드는 게시하지 않습니다: ${manifest.target}`);
    await verifyArtifacts(base, manifest);
    manifests.push({ base, manifest });
  }
  const required = Object.entries(config.targets).flatMap(([os, archs]) => archs.map(arch => `${os}-${arch}`)).sort();
  const found = manifests.map(({ manifest }) => manifest.target).sort();
  if (JSON.stringify(found) !== JSON.stringify(required)) throw new Error(`필수 OS·CPU 산출물이 갖춰지지 않았습니다. 필요: ${required.join(', ')}`);
  const { source, version } = manifests[0].manifest;
  if (manifests.some(({ manifest }) => manifest.source !== source || manifest.version !== version)) throw new Error('모든 산출물은 같은 커밋·버전이어야 합니다.');
  return { manifests, version };
}

// 초안 릴리스까지만 만든다. 공개 전환은 관리자 승인 뒤 별도로 한다.
export async function publish(project, args, { env = process.env, exec = (command, list) => run(command, list, { env }) } = {}) {
  const { config } = project;
  const missing = missingSecrets(config, env);
  if (missing.length) throw new Error(`게시 비밀값이 없어 실행하지 않습니다: ${missing.join(', ')}`);
  if (!args.from || !args.repo) throw new Error('--from <빌드 폴더,...>과 --repo <소유자/저장소>가 필요합니다.');
  if (!/^[\w.-]+\/[\w.-]+$/.test(args.repo)) throw new Error('--repo 형식은 소유자/저장소입니다.');
  const { manifests, version } = await readManifests(config, args.from.split(','));
  const tag = args.tag ?? `v${version}`;
  await exec('gh', ['release', 'create', tag, '--repo', args.repo, '--draft', '--title', `${config.app.productName} ${version}`]);
  const files = manifests.flatMap(({ base, manifest }) => manifest.artifacts.map(file => join(base, 'artifacts', file.name)));
  await exec('gh', ['release', 'upload', tag, ...files, '--repo', args.repo]);
  console.log(JSON.stringify({ 결과: '초안 릴리스 게시', 태그: tag, 저장소: args.repo, 자산: files.length }));
  return { tag, files };
}

const commands = {
  plan: { run: plan, options: { os: 'value', arch: 'value', version: 'value', out: 'value', feed: 'value', 'test-feed': 'flag', 'test-id': 'value' } },
  build: { run: build, options: { os: 'value', arch: 'value', version: 'value', out: 'value', feed: 'value', 'test-feed': 'flag', 'test-id': 'value' } },
  publish: { run: publish, options: { from: 'value', repo: 'value', tag: 'value' } },
};

// 하위 명령 없이 --로 시작하면 기존 호출(package.mjs --os win)과 같은 build다.
export async function main(project, argv) {
  try {
    const named = Boolean(argv[0]) && !argv[0].startsWith('--');
    const name = named ? argv[0] : 'build';
    const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
    if (!command) throw new Error(`알 수 없는 단계: ${name}. plan, build, publish 중 하나여야 합니다.`);
    await command.run(project, options(argv.slice(named ? 1 : 0), command.options));
  } catch (error) { cliError(error); }
}
