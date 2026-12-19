import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { verifyInstalled } from './acquire.mjs';
import { cliError, inside, isolatedEnv, isMain, lock, options, repoRoot, run, sha256 } from './common.mjs';

// C3에 필요한 공개 계약만 추출한다. 참조 정의의 검증 의미는 바꾸지 않는다.
export const contracts = {
  clientRequests: {
    initialize: ['v1', 'InitializeParams', 'InitializeResponse'],
    'account/read': ['v2', 'GetAccountParams', 'GetAccountResponse'],
    'account/login/start': ['v2', 'LoginAccountParams', 'LoginAccountResponse'],
    'account/login/cancel': ['v2', 'CancelLoginAccountParams', 'CancelLoginAccountResponse'],
    'account/logout': ['v2', null, 'LogoutAccountResponse'],
    'account/rateLimits/read': ['v2', 'NullableGetAccountRateLimitsParams', 'GetAccountRateLimitsResponse'],
    'model/list': ['v2', 'ModelListParams', 'ModelListResponse'],
    'thread/start': ['v2', 'ThreadStartParams', 'ThreadStartResponse'],
    'thread/resume': ['v2', 'ThreadResumeParams', 'ThreadResumeResponse'],
    'thread/delete': ['v2', 'ThreadDeleteParams', 'ThreadDeleteResponse'],
    'thread/goal/clear': ['v2', 'ThreadGoalClearParams', 'ThreadGoalClearResponse'],
    'turn/start': ['v2', 'TurnStartParams', 'TurnStartResponse'],
    'turn/interrupt': ['v2', 'TurnInterruptParams', 'TurnInterruptResponse'],
  },
  serverRequests: {
    'item/tool/call': ['', 'DynamicToolCallParams', 'DynamicToolCallResponse'],
    'currentTime/read': ['', 'CurrentTimeReadParams', 'CurrentTimeReadResponse'],
    'item/commandExecution/requestApproval': ['', 'CommandExecutionRequestApprovalParams', 'CommandExecutionRequestApprovalResponse'],
    'item/fileChange/requestApproval': ['', 'FileChangeRequestApprovalParams', 'FileChangeRequestApprovalResponse'],
    'item/permissions/requestApproval': ['', 'PermissionsRequestApprovalParams', 'PermissionsRequestApprovalResponse'],
    'item/tool/requestUserInput': ['', 'ToolRequestUserInputParams', 'ToolRequestUserInputResponse'],
    'mcpServer/elicitation/request': ['', 'McpServerElicitationRequestParams', 'McpServerElicitationRequestResponse'],
  },
  notifications: {
    'account/login/completed': ['v2', 'AccountLoginCompletedNotification'],
    'account/updated': ['v2', 'AccountUpdatedNotification'],
    'account/rateLimits/updated': ['v2', 'AccountRateLimitsUpdatedNotification'],
    'thread/started': ['v2', 'ThreadStartedNotification'],
    'turn/started': ['v2', 'TurnStartedNotification'],
    'turn/completed': ['v2', 'TurnCompletedNotification'],
    'item/started': ['v2', 'ItemStartedNotification'],
    'item/completed': ['v2', 'ItemCompletedNotification'],
    'item/agentMessage/delta': ['v2', 'AgentMessageDeltaNotification'],
    'serverRequest/resolved': ['v2', 'ServerRequestResolvedNotification'],
    'thread/goal/updated': ['v2', 'ThreadGoalUpdatedNotification'],
    'thread/goal/cleared': ['v2', 'ThreadGoalClearedNotification'],
    error: ['v2', 'ErrorNotification'],
  },
};
export const schemaPath = join(repoRoot, `packages/core/src/providers/codex/schema/${lock.version}.json`);

const rootSchema = ({ $schema, definitions, title, ...body }) => body;

export function references(value) {
  if (!value || typeof value !== 'object') return [];
  return [...(typeof value.$ref === 'string' ? [value.$ref] : []),
    ...Object.values(value).flatMap(references)];
}

async function importSchema(directory, folder, name, inputs, add) {
  const file = folder ? `${folder}/${name}.json` : `${name}.json`;
  const text = await readFile(join(directory, file), 'utf8');
  inputs.set(file, text);
  const source = JSON.parse(text);
  for (const [key, value] of Object.entries(source.definitions ?? {})) add(key, value);
  add(name, source);
}

export async function projectSchemas(directory) {
  const all = new Map();
  const methods = {};
  const inputs = new Map();
  function add(name, schema) {
    const normalized = rootSchema(schema);
    if (all.has(name) && JSON.stringify(all.get(name)) !== JSON.stringify(normalized)) {
      throw new Error(`스키마 정의 충돌: ${name}`);
    }
    all.set(name, normalized);
  }
  for (const [group, entries] of Object.entries(contracts)) {
    methods[group] = {};
    for (const [method, [folder, ...names]] of Object.entries(entries)) {
      methods[group][method] = names.map(name => name ? `#/definitions/${name}` : null);
      for (const name of names.filter(Boolean)) {
        await importSchema(directory, folder, name, inputs, add);
      }
    }
  }
  const definitions = {};
  function include(ref) {
    if (!ref.startsWith('#/definitions/')) throw new Error(`외부 스키마 참조: ${ref}`);
    const name = ref.slice('#/definitions/'.length);
    if (Object.hasOwn(definitions, name)) return;
    if (!all.has(name)) throw new Error(`없는 스키마 참조: ${ref}`);
    definitions[name] = all.get(name);
    references(definitions[name]).forEach(include);
  }
  for (const entries of Object.values(methods)) {
    for (const refs of Object.values(entries)) refs.filter(Boolean).forEach(include);
  }
  const sourceSha256 = sha256([...inputs].sort(([a], [b]) => a < b ? -1 : 1)
    .map(([file, text]) => `${file}\n${text}`).join('\n'));
  const header = { $schema: 'http://json-schema.org/draft-07/schema#',
    'x-companion': { version: lock.version, sourceCommit: lock.sourceCommit, experimental: true,
      sourceSha256, methods } };
  // 생성물은 정의 하나당 한 줄이다. 원본 설명과 모든 검증 키워드를 보존한다.
  const lines = Object.keys(definitions).sort().map(name => `    ${JSON.stringify(name)}: ${JSON.stringify(definitions[name])}`);
  const result = `${JSON.stringify(header, null, 2).slice(0, -2)},\n  "definitions": {\n${lines.join(',\n')}\n  }\n}\n`;
  if (Buffer.byteLength(result) > 512 * 1024) throw new Error('제공자 스키마 크기 한도 초과');
  return result;
}

export async function generateSchema(runtime, { write = false, output = schemaPath } = {}) {
  const installed = await verifyInstalled(resolve(runtime));
  const temporary = await mkdtemp(join(tmpdir(), 'companion-schema-'));
  try {
    const home = join(temporary, 'home');
    await mkdir(home);
    const env = isolatedEnv(home);
    const { stdout } = await run(installed.executable, ['--version'], { env, timeout: 15_000, windowsHide: true });
    if (stdout.trim() !== `codex-cli ${lock.version}`) throw new Error('실행 파일 버전 불일치');
    const directory = join(temporary, 'schemas');
    await run(installed.executable, ['app-server', 'generate-json-schema', '--experimental', '--out', directory],
      { env, timeout: 30_000, windowsHide: true });
    const text = await projectSchemas(directory);
    if (write) {
      await mkdir(dirname(output), { recursive: true });
      await writeFile(output, text);
    } else if ((await readFile(output, 'utf8')).replace(/\r\n/g, '\n') !== text) {
      throw new Error('고정 제공자 스키마와 생성 결과 불일치');
    }
    return sha256(text);
  } finally {
    inside(tmpdir(), temporary);
    await rm(temporary, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) {
  try {
    const args = options(process.argv.slice(2), { runtime: 'value', write: 'flag', check: 'flag' });
    if (!args.runtime || Boolean(args.write) === Boolean(args.check)) throw new Error('--runtime과 --write 또는 --check가 필요함');
    const hash = await generateSchema(args.runtime, { write: args.write });
    console.log(JSON.stringify({ 결과: args.write ? '스키마 생성' : '스키마 일치', 버전: lock.version, sha256: hash }));
  } catch (error) { cliError(error); }
}
