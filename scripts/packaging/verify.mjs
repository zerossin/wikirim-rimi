import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { cp, chmod, mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join, resolve, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { verifyArtifacts } from './common/artifacts.mjs';
import { loadConfig } from './common/config.mjs';
import { options, isMain, cliError, json, run, repoRoot } from '../codex/common.mjs';

export function verifyReport(report, manifest) {
  if (!report.packaged || report.version !== manifest.version || report.source !== manifest.source ||
    report.sourceFingerprint !== manifest.sourceFingerprint || !report.runtimeVersion.includes(manifest.runtimeVersion)) {
    throw new Error('실행된 설치판의 버전·소스가 빌드 명세와 다릅니다.');
  }
}

async function waitFor(path, child, timeout = 180_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try { return await json(path); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (child?.exitCode !== null && child?.exitCode !== undefined) throw new Error(`앱이 실행 증거 없이 종료됐습니다: ${child.exitCode}`);
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error(`실행 증거 시간 초과: ${basename(path)}`);
}

function launch(exe, args, env, log) {
  const child = spawn(exe, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', bytes => log.push(bytes.toString()));
  child.stderr.on('data', bytes => log.push(bytes.toString()));
  child.on('error', error => log.push(error.message));
  child.completion = once(child, 'exit');
  return child;
}

async function artifact(base, suffix) {
  const directory = join(base, 'artifacts');
  const names = (await readdir(directory)).filter(name => name.endsWith(suffix));
  if (names.length !== 1) throw new Error('설치 산출물은 정확히 하나여야 합니다.');
  return join(directory, names[0]);
}

async function serverFor(directory, route, port, requests) {
  const server = createServer(async (request, response) => {
    try {
      const path = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
      if (!path.startsWith(`/${route}/`) || basename(path) !== path.slice(route.length + 2)) throw new Error('경로 거부');
      const file = join(directory, basename(path));
      const size = (await stat(file)).size;
      requests.push({ path, range: request.headers.range ?? null });
      const range = request.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
      let start = 0;
      let end = size - 1;
      if (range) {
        start = Number(range[1]); end = range[2] ? Number(range[2]) : end;
        response.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
      } else response.writeHead(200, { 'Content-Length': size });
      createReadStream(file, { start, end }).pipe(response);
    } catch { response.writeHead(404).end(); }
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

// NSIS 제거 항목은 제품마다 하나라서 시험 설치가 정식 설치를 덮어쓴다. 실행 파일 이름은 제거 명령 안에 그대로 있다.
export async function windowsInstalled(executableName, env = process.env) {
  const root = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';
  const output = [];
  const child = launch('reg', ['query', root, '/s', '/d', '/f', `Uninstall ${executableName}.exe`], env, output);
  const errors = [];
  child.stderr.on('data', bytes => errors.push(bytes));
  await once(child, 'close');
  // reg는 일치 없음과 조회 오류 모두 1로 끝난다. 오류를 설치 없음으로 읽으면 거절 장치가 뚫린다.
  if (child.exitCode > 1 || errors.length) throw new Error(`설치 기록 조회 실패: ${child.exitCode}`);
  return child.exitCode === 0;
}

async function removeWindowsInstall(installed, executableName, env, log) {
  if (!await windowsInstalled(executableName, env)) return;
  const [code] = await launch(join(installed, `Uninstall ${executableName}.exe`), ['/S', '/currentuser'], env, log).completion;
  if (code !== 0) throw new Error(`시험 설치 제거 실패: ${code}`);
  // 제거 프로그램은 자신을 임시 폴더로 복사해 다시 실행하고 바로 끝나므로 제거 항목이 사라질 때까지 기다린다.
  const deadline = Date.now() + 120_000;
  while (await windowsInstalled(executableName, env)) {
    if (Date.now() > deadline) throw new Error('시험 설치 제거 시간 초과: 바로가기·제거 항목이 증거 폴더를 가리킵니다.');
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

async function loadBuilds(args) {
  if (!['win32', 'linux'].includes(process.platform)) throw new Error('이 시험은 Windows·Linux 설치판용입니다.');
  const previous = resolve(args.from);
  const next = resolve(args.to);
  const before = await json(join(previous, 'manifest.json'));
  const after = await json(join(next, 'manifest.json'));
  await verifyArtifacts(previous, before);
  await verifyArtifacts(next, after);
  const head = (await run('git', ['-C', repoRoot, 'rev-parse', 'HEAD'])).stdout.trim();
  if (after.source !== head) throw new Error('최종 커밋에서 만든 N+1 패키지를 검증해 주세요.');
  if (!before.testFeed || !after.testFeed || before.target !== after.target || before.version === after.version) throw new Error('서로 다른 두 로컬 시험 버전이 필요합니다.');
  const { app } = await loadConfig(join(repoRoot, 'release.config.json'));
  if (process.platform === 'win32' && await windowsInstalled(app.executableName)) {
    throw new Error(`${app.productName}이(가) 이미 설치돼 있어 검증하지 않습니다. 시험 설치가 정식 설치를 덮어쓰므로 먼저 제거하세요.`);
  }
  return { previous, next, before, after, app };
}

async function installPrevious(previous, installed, app, env, log) {
  if (process.platform === 'win32') {
    const installer = await artifact(previous, '.exe');
    const [code] = await launch(installer, ['/S', `/D=${installed}`], env, log).completion;
    if (code !== 0) throw new Error(`NSIS 설치 실패: ${code}`);
    return join(installed, `${app.executableName}.exe`);
  }
  const executable = join(installed, basename(await artifact(previous, '.AppImage')));
  await cp(await artifact(previous, '.AppImage'), executable);
  await chmod(executable, 0o755);
  return executable;
}

export async function verify(args) {
  const { previous, next, before, after, app } = await loadBuilds(args);
  const evidence = resolve(args.evidence);
  await mkdir(evidence, { recursive: false });
  const beforeConfig = await json(join(previous, 'stage/release.json'));
  const afterConfig = await json(join(next, 'stage/release.json'));
  if (!beforeConfig.testId || beforeConfig.testId !== afterConfig.testId) throw new Error('두 버전의 합성 시험 식별자가 같아야 합니다.');
  // NSIS는 Explorer의 환경으로 재실행한다. 하네스의 실행별 TEMP를 시험 앱에 상속하지 않는다.
  const testTemp = process.platform === 'win32' ? join(process.env.LOCALAPPDATA, 'Temp') : tmpdir();
  const home = join(testTemp, 'companion-package-test', beforeConfig.testId);
  const installed = join(evidence, 'installed');
  await mkdir(join(testTemp, 'companion-package-test'), { recursive: true });
  await mkdir(home); await mkdir(installed);
  const log = [];
  const requests = [];
  const env = { ...process.env, APPIMAGE_EXTRACT_AND_RUN: '1' };
  if (process.platform === 'win32') { env.TEMP = testTemp; env.TMP = testTemp; }
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.COMPANION_PACKAGE_SMOKE_UPDATE;
  let executable; let server; let first; let updating; let summary; let cleanupError;
  try {
    executable = await installPrevious(previous, installed, app, env, log);
    server = await serverFor(join(next, 'artifacts'), process.platform === 'win32' ? 'win' : 'linux', Number(args.port ?? 18765), requests);
    first = launch(executable, [], env, log);
    const initial = await waitFor(join(home, `started-${before.version}.json`), first);
    await first.completion;
    updating = launch(executable, [], { ...env, COMPANION_PACKAGE_SMOKE_UPDATE: '1' }, log);
    const updated = await waitFor(join(home, `started-${after.version}.json`));
    verifyReport(initial, before); verifyReport(updated, after);
    if (initial.preserved || !updated.preserved || updated.sqlite !== '합성 보존 자료') throw new Error('설치·자료 보존 검사 실패');
    summary = { result: 'pass', builds: { before, after }, initial, updated, update: await json(join(home, 'update.json')), requests };
    await mkdir(join(evidence, 'user-data'));
    for (const name of [`started-${before.version}.json`, `started-${after.version}.json`, 'update.json']) await cp(join(home, name), join(evidence, 'user-data', name));
    await writeFile(join(evidence, 'summary.json'), JSON.stringify(summary, null, 2));
    console.log(JSON.stringify({ 결과: '설치·업데이트·자료 보존 통과', 이전: before.version, 이후: after.version, 증거: evidence }));
    await updating.completion;
  } finally {
    server?.closeAllConnections(); server?.close();
    first?.kill(); updating?.kill();
    // 제거 실패가 시험의 원래 오류를 가리지 않게 기록해 두고, 시험이 통과했을 때만 실패로 올린다.
    if (process.platform === 'win32') {
      await removeWindowsInstall(installed, app.executableName, env, log).catch(error => { cleanupError = error; log.push(`${error.message}
`); });
    }
    await writeFile(join(evidence, 'process.log'), log.join(''));
  }
  if (cleanupError) throw cleanupError;
  return summary;
}

if (isMain(import.meta.url)) {
  try { await verify(options(process.argv.slice(2), { from: 'value', to: 'value', evidence: 'value', port: 'value' })); }
  catch (error) { cliError(error); }
}
