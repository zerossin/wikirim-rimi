import { createWriteStream } from 'node:fs';
import { access, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { cliError, digestFile, hostTarget, inside, inventory, isMain, json, lock, options,
  repoRoot, run, runtimeNotices, sha256, systemTar, targetSpec } from './common.mjs';

const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;

export async function verifyArchive(path, spec) {
  if (`sha512-${await digestFile(path, 'sha512', 'base64')}` !== spec.integrity) {
    throw new Error('런타임 SHA-512 불일치');
  }
}

export function validateEntries(names, kinds) {
  const seen = new Set();
  if (!names.length || names.length !== kinds.length) throw new Error('압축 목록 불일치');
  for (let i = 0; i < names.length; i++) {
    const name = names[i].replace(/\/$/, '');
    const parts = name.split('/');
    if (!['-', 'd'].includes(kinds[i]) || parts[0] !== 'package' ||
        parts.some(p => !p || p === '..' || p === '.') || /[\\:\x00-\x1f]/.test(name) ||
        seen.has(name.toLowerCase())) throw new Error(`안전하지 않은 압축 항목: ${names[i]}`);
    seen.add(name.toLowerCase());
  }
}

async function download(url, path, maxBytes = MAX_ARCHIVE_BYTES) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(180_000) });
  if (!response.ok || !response.body) throw new Error(`런타임 다운로드 HTTP ${response.status}`);
  let bytes = 0;
  await pipeline(Readable.fromWeb(response.body), new Transform({
    transform(chunk, _encoding, next) {
      bytes += chunk.length;
      next(bytes > maxBytes ? new Error('다운로드 크기 한도 초과') : null, chunk);
    },
  }), createWriteStream(path, { flags: 'wx' }));
}

export async function inspectPackage(root, target) {
  const spec = targetSpec(target);
  const pkg = await json(join(root, 'package/package.json'));
  const base = `package/vendor/${spec.triple}`;
  const native = await json(join(root, base, 'codex-package.json'));
  const [os, cpu] = target.split('-');
  const exe = os === 'win32' ? '.exe' : '';
  if (pkg.name !== '@openai/codex' || pkg.version !== `${lock.version}-${target}` ||
      !pkg.os?.includes(os) || !pkg.cpu?.includes(cpu) || native.layoutVersion !== 1 ||
      native.version !== lock.version || native.target !== spec.triple || native.variant !== 'codex' ||
      native.entrypoint !== `bin/codex${exe}` || native.resourcesDir !== 'codex-resources' ||
      native.pathDir !== 'codex-path') throw new Error('패키지·런타임 manifest 불일치');
  const required = [`bin/codex${exe}`, `bin/codex-code-mode-host${exe}`, `codex-path/rg${exe}`,
    'codex-resources/voice/NOTICE.md', 'codex-resources/voice/sources.json'];
  if (os === 'win32') required.push('codex-resources/codex-command-runner.exe',
    'codex-resources/codex-windows-sandbox-setup.exe', 'codex-resources/voice/windows-crt.json');
  required.push(...(spec.resources ?? []).map(resource => resource.path));
  for (const file of required) await access(inside(root, `${base}/${file}`));
  return { base, executable: `${base}/${native.entrypoint}` };
}

export async function licenses(root, target, base) {
  const voice = `${base}/codex-resources/voice`;
  const sources = await json(join(root, voice, 'sources.json'));
  return {
    version: lock.version, target, redistributionReview: 'pending',
    components: [
      { name: 'Codex', license: 'Apache-2.0', notices: lock.supplementalNotices.map(x => x.path),
        sourceCommit: lock.sourceCommit },
      { name: 'Ratatui 유래 코드', license: 'MIT', notice: 'licenses/codex/NOTICE' },
      { name: 'ripgrep', license: 'MIT OR Unlicense', path: `${base}/codex-path`,
        source: `https://github.com/openai/codex/blob/${lock.sourceCommit}/scripts/codex_package/rg` },
      { name: 'V8 및 정적 링크 종속물', license: '상류 라이선스 전체 확인 필요',
        source: `https://github.com/openai/codex/blob/${lock.sourceCommit}/codex-rs/Cargo.lock` },
      ...(targetSpec(target).resources ?? []).map(({ notice, ...resource }) => ({
        ...resource, path: `${base}/${resource.path}`, notices: [notice.path],
      })),
      ...sources.sources.filter(x => x.role === 'native-library').map(x => ({
        name: x.name, version: x.version, source: x.url, sha256: x.sha256,
        notices: `${voice}/NOTICE.md`, licenses: `${voice}/licenses`,
      })),
      ...(sources.bundled_sources ?? []).map(x => ({ ...x, notices: `${voice}/NOTICE.md` })),
      ...(target.startsWith('win32-') ? [{ name: 'Microsoft Visual C++ Runtime',
        license: '별도 Microsoft 조건', metadata: `${voice}/windows-crt.json` }] : []),
    ],
  };
}

export async function verifyInstalled(root, { native = true, expectedTarget } = {}) {
  const manifest = await json(join(root, 'runtime.json'));
  if (expectedTarget !== undefined && manifest.target !== expectedTarget) {
    throw new Error(`요청한 취득 대상과 캐시 대상 불일치: ${expectedTarget}, ${manifest.target}`);
  }
  const spec = targetSpec(manifest.target);
  if (manifest.formatVersion !== 1 || manifest.version !== lock.version || manifest.integrity !== spec.integrity ||
      manifest.sourceCommit !== lock.sourceCommit) throw new Error('취득 manifest 고정 값 불일치');
  if (native && manifest.target !== hostTarget) throw new Error(`현재 환경에서 실행할 수 없는 대상: ${manifest.target}`);
  const paths = await inspectPackage(root, manifest.target);
  const actual = await inventory(join(root, 'package'));
  const expected = manifest.files.filter(x => x.path.startsWith('package/'))
    .map(x => ({ ...x, path: x.path.slice(8) }));
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('동봉 파일 누락·추가 또는 해시 불일치');
  if (actual.length !== spec.fileCount || actual.reduce((n, file) => n + file.size, 0) !== spec.unpackedSize) {
    throw new Error('동봉 파일 수·크기와 공개 패키지 고정 값 불일치');
  }
  for (const notice of runtimeNotices(manifest.target)) {
    if (await digestFile(inside(root, notice.path)) !== notice.sha256) throw new Error('추가 고지 해시 불일치');
  }
  const licensesSha256 = sha256(`${JSON.stringify(await licenses(root, manifest.target, paths.base), null, 2)}\n`);
  if (manifest.licensesSha256 !== licensesSha256 || await digestFile(join(root, 'licenses.json')) !== licensesSha256) {
    throw new Error('라이선스 목록과 현재 자원 선언 불일치');
  }
  return { ...manifest, executable: inside(root, paths.executable) };
}

export async function acquire({ target = hostTarget, out, archive } = {}) {
  const spec = targetSpec(target);
  const destination = resolve(out ?? join(repoRoot, 'out/codex', target));
  let exists = false;
  try { await access(destination); exists = true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (exists) return await verifyInstalled(destination, { native: false, expectedTarget: target });
  await mkdir(dirname(destination), { recursive: true });
  const stage = await mkdtemp(join(dirname(destination), '.codex-'));
  try {
    const tgz = archive ? resolve(archive) : join(stage, 'source.tgz');
    if (!archive) await download(spec.url, tgz);
    await verifyArchive(tgz, spec);
    const tar = systemTar();
    const { stdout: names } = await run(tar, ['-tzf', tgz], { maxBuffer: 1024 * 1024 });
    const { stdout: verbose } = await run(tar, ['-tvzf', tgz], { maxBuffer: 1024 * 1024 });
    validateEntries(names.trim().split(/\r?\n/), verbose.trim().split(/\r?\n/).map(x => x[0]));
    const bundle = join(stage, 'bundle');
    await mkdir(bundle);
    await run(tar, ['-xzf', tgz, '-C', bundle, '--no-same-owner']);
    const { base } = await inspectPackage(bundle, target);
    const files = (await inventory(join(bundle, 'package'))).map(x => ({ ...x, path: `package/${x.path}` }));
    if (files.length !== spec.fileCount || files.reduce((n, x) => n + x.size, 0) !== spec.unpackedSize) {
      throw new Error('공개 패키지 파일 수·크기 불일치');
    }
    for (const notice of runtimeNotices(target)) {
      const path = inside(bundle, notice.path);
      await mkdir(dirname(path), { recursive: true });
      await download(notice.url, path, 128 * 1024);
      if (await digestFile(path) !== notice.sha256) throw new Error('추가 고지 SHA-256 불일치');
    }
    const licenseText = `${JSON.stringify(await licenses(bundle, target, base), null, 2)}\n`;
    await writeFile(join(bundle, 'licenses.json'), licenseText);
    const manifest = { formatVersion: 1, version: lock.version, target, integrity: spec.integrity,
      sourceCommit: lock.sourceCommit, licensesSha256: sha256(licenseText), files };
    await writeFile(join(bundle, 'runtime.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    try { await rename(bundle, destination); }
    catch (error) {
      // 동시 취득이 먼저 게시한 묶음도 전체 검증을 통과한 경우에만 재사용한다.
      try { await verifyInstalled(destination, { native: false, expectedTarget: target }); }
      catch { throw error; }
    }
    return manifest;
  } finally {
    // mkdtemp으로 직접 만든 형제 임시 폴더만 지운다. 기존 목적지는 변경하지 않는다.
    inside(dirname(destination), stage);
    await rm(stage, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) {
  try {
    const args = options(process.argv.slice(2), { target: 'value', out: 'value', archive: 'value' });
    const result = await acquire(args);
    console.log(JSON.stringify({ 결과: '취득 완료', 대상: result.target, 버전: result.version, 파일: result.files.length }));
  } catch (error) { cliError(error); }
}
