import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { codexSourceCommit, codexVersion, CodexError } from './protocol.js';
import { CodexRpc } from './rpc.js';

const run = promisify(execFile);
interface Manifest {
  formatVersion: number; version: string; sourceCommit: string; target: string;
  files: { path: string; sha256: string }[];
}
export interface RuntimeOptions {
  readonly runtimeDirectory: string;
  readonly dataDirectory: string;
  readonly credentialStore?: 'keyring' | 'ephemeral';
  readonly requestTimeoutMs?: number;
  readonly loginTimeoutMs?: number;
  /** 응답이 이 시간 동안 아무 진행도 없으면 멈춘다. 도구 실행과 사용자 답을 기다리는 시간은 재지 않는다. */
  readonly turnIdleTimeoutMs?: number;
}

function inside(root: string, path: string): string {
  const result = resolve(root, path);
  const child = relative(root, result);
  if (!child || child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) {
    throw new CodexError('runtime-path', '동봉 실행 환경 밖의 경로입니다.');
  }
  return result;
}

const json = async (path: string): Promise<Record<string, unknown>> => JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;

export async function verifyBundle(directory: string): Promise<string> {
  if (!isAbsolute(directory)) throw new CodexError('runtime-path', '실행 환경의 절대 경로가 필요합니다.');
  const root = await realpath(directory);
  const manifest = await json(join(root, 'runtime.json')) as unknown as Manifest;
  if (manifest.formatVersion !== 1 || manifest.version !== codexVersion || manifest.sourceCommit !== codexSourceCommit ||
      manifest.target !== `${process.platform}-${process.arch}`) throw new CodexError('runtime-version', '실행 환경 버전 또는 대상이 맞지 않습니다.');
  const triples: Record<string, string> = { 'win32-x64': 'x86_64-pc-windows-msvc', 'linux-x64': 'x86_64-unknown-linux-musl',
    'darwin-x64': 'x86_64-apple-darwin', 'darwin-arm64': 'aarch64-apple-darwin' };
  const triple = triples[manifest.target];
  if (!triple) throw new CodexError('runtime-target', '지원하지 않는 실행 환경입니다.');
  const base = `package/vendor/${triple}`;
  const pkg = await json(join(root, 'package/package.json'));
  const native = await json(join(root, base, 'codex-package.json'));
  const entrypoint = `bin/codex${process.platform === 'win32' ? '.exe' : ''}`;
  if (pkg.name !== '@openai/codex' || pkg.version !== `${codexVersion}-${manifest.target}` ||
      native.version !== codexVersion || native.target !== triple || native.layoutVersion !== 1 ||
      native.variant !== 'codex' || native.entrypoint !== entrypoint || native.resourcesDir !== 'codex-resources' || native.pathDir !== 'codex-path') {
    throw new CodexError('runtime-manifest', '동봉 패키지 manifest가 맞지 않습니다.');
  }
  if (!manifest.files?.some(file => file.path === `${base}/${entrypoint}`)) throw new CodexError('runtime-manifest', '실행 파일 해시가 없습니다.');
  for (const file of manifest.files) {
    const path = inside(root, file.path);
    inside(root, await realpath(path));
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    if (hash.digest('hex') !== file.sha256) throw new CodexError('runtime-integrity', '동봉 파일 해시가 맞지 않습니다.');
  }
  return inside(root, `${base}/${entrypoint}`);
}

export function runtimeEnvironment(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'Path', 'TEMP', 'TMP', 'TMPDIR', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return { ...env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
    XDG_CACHE_HOME: home, CODEX_HOME: home, CODEX_SQLITE_HOME: home, RUST_LOG: 'off' };
}

/** 제공자의 기능은 런타임 기본값을 따르고 필요한 것만 켠다. 경계는 공식 승인과 샌드박스다. */
export function runtimeConfiguration(store: 'keyring' | 'ephemeral'): string {
  if (!['keyring', 'ephemeral'].includes(store)) throw new CodexError('credential-store', 'OS 저장소와 메모리 인증만 허용합니다.');
  return `model_provider = "openai"
forced_login_method = "chatgpt"
cli_auth_credentials_store = "${store}"
approval_policy = "on-request"
sandbox_mode = "read-only"
check_for_update_on_startup = false
[features]
goals = true
default_mode_request_user_input = true
`;
}

export async function initializeRpc(rpc: CodexRpc, home: string): Promise<void> {
  const init = await rpc.request<{ codexHome: string }>('initialize', {
    clientInfo: { name: 'companion', title: 'Companion', version: '0.0.0' }, capabilities: { experimentalApi: true, mcpServerOpenaiFormElicitation: true },
  });
  if (resolve(init.codexHome) !== resolve(home)) throw new CodexError('runtime-home', '전용 인증 홈이 적용되지 않았습니다.');
  rpc.initialized();
}

export async function openRuntime(options: RuntimeOptions): Promise<{ rpc: CodexRpc; workspace: string }> {
  if (!isAbsolute(options.dataDirectory)) throw new CodexError('data-path', '앱 자료 폴더의 절대 경로가 필요합니다.');
  const configuration = runtimeConfiguration(options.credentialStore ?? 'keyring');
  for (const timeout of [options.requestTimeoutMs, options.loginTimeoutMs, options.turnIdleTimeoutMs]) {
    if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1 || timeout > 2_147_483_647)) {
      throw new CodexError('timeout', '제한 시간이 잘못되었습니다.');
    }
  }
  const executable = await verifyBundle(options.runtimeDirectory);
  const home = join(options.dataDirectory, 'codex-home');
  const workspace = join(options.dataDirectory, 'workspace');
  await mkdir(home, { recursive: true, mode: 0o700 });
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  await writeFile(join(home, 'config.toml'), configuration, { mode: 0o600 });
  const env = runtimeEnvironment(home);
  const version = await run(executable, ['--version'], { env, windowsHide: true, timeout: 15_000, maxBuffer: 4096 });
  if (version.stdout.trim() !== `codex-cli ${codexVersion}`) throw new CodexError('runtime-version', '실행 파일 버전이 맞지 않습니다.');
  const child = spawn(executable, ['app-server', '--listen', 'stdio://'], { cwd: workspace, env, stdio: 'pipe', windowsHide: true });
  const rpc = new CodexRpc(child, options.requestTimeoutMs);
  try { await initializeRpc(rpc, home); return { rpc, workspace }; }
  catch (error) { await rpc.close(); throw error; }
}
