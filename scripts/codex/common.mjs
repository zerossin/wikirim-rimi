import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 범용 도구의 원본은 패키징 공용부 하나다.
export { run, sha256, json, inside, digestFile, inventory, options, isMain, cliError } from '../packaging/common/util.mjs';

export const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
export const lock = JSON.parse(await readFile(new URL('./runtime.lock.json', import.meta.url), 'utf8'));
export const hostTarget = `${process.platform}-${process.arch}`;

export function targetSpec(target) {
  if (!Object.hasOwn(lock.targets, target)) throw new Error(`지원하지 않는 대상: ${target}`);
  return lock.targets[target];
}

export function runtimeNotices(target) {
  return [...lock.supplementalNotices, ...(targetSpec(target).resources ?? []).map(resource => resource.notice)];
}

export function systemTar() {
  if (process.platform !== 'win32') return 'tar';
  const osRoot = process.env.SystemRoot || process.env.WINDIR;
  if (!osRoot) throw new Error('Windows 기본 tar 경로를 확인할 수 없음');
  return join(osRoot, 'System32', 'tar.exe');
}

// 실행 환경의 인증·프록시·전역 Codex 설정을 상속하지 않는 검증 전용 환경이다.
export function isolatedEnv(home) {
  const env = {};
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'Path', 'TEMP', 'TMP', 'TMPDIR']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return { ...env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home,
    XDG_DATA_HOME: home, XDG_CACHE_HOME: home, CODEX_HOME: home,
    CODEX_SQLITE_HOME: home, NO_PROXY: '127.0.0.1,localhost', RUST_LOG: 'off' };
}
