import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { standaloneFixture, standaloneCommand } from './standalone-support.mjs';
import { code } from '../w2/support.mjs';
import { TestRpc } from '../../scripts/codex/rpc.mjs';
import { runtimeConfiguration, runtimeEnvironment, verifyBundle } from '../../packages/core/dist/providers/codex/runtime.js';
import { hostTarget, repoRoot } from '../../scripts/codex/common.mjs';

const run = promisify(execFile);
const sse = (value) => `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`;
async function inferenceFixture() {
  const tools = [];
  const server = createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const bytes = Buffer.concat(chunks); const raw = request.headers['content-encoding'] === 'gzip' ? gunzipSync(bytes) : bytes;
    const body = raw.length ? JSON.parse(raw.toString()) : {}; tools.push(...body.tools ?? []);
    if (request.url.startsWith('/v1/responses')) {
      const id = 'synthetic-local-recognition';
      response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end([
        { type: 'response.created', response: { id } },
        { type: 'response.output_item.done', item: { id: 'synthetic-answer', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '합성 연결 확인' }] } },
        { type: 'response.completed', response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      ].map(sse).join('')); return;
    }
    if (request.url.startsWith('/v1/messages') && !request.url.includes('count_tokens')) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end([
        { type: 'message_start', message: { id: 'synthetic-claude', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '합성 연결 확인' } },
        { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }, { type: 'message_stop' },
      ].map(sse).join('')); return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ input_tokens: 1 }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, tools,
    close: async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); } };
}

test('실제 Claude Code와 Codex가 로컬 MCP 도구를 인식한다 (추론은 합성 loopback)', {
  skip: process.env.COMPANION_MCP_CLIENTS !== '1', timeout: 90_000,
}, async (t) => {
  assert.ok(process.env.COMPANION_CLAUDE_EXECUTABLE, '설치된 Claude Code 실행 파일의 절대 경로가 필요합니다.');
  const f = await standaloneFixture(); const directory = await mkdtemp(join(tmpdir(), 'companion-mcp-clients-'));
  let rpc; const mock = await inferenceFixture();
  t.after(async () => { await rpc?.close(); await mock.close(); await f.close(); await rm(directory, { recursive: true, force: true }); });
  const command = await standaloneCommand(); const args = [...command.args, '--mcp', '--data-dir', f.directory];
  const home = join(directory, 'codex'); const workspace = join(directory, 'workspace');
  await mkdir(home); await mkdir(workspace);
  await writeFile(join(home, 'config.toml'), runtimeConfiguration('ephemeral').replace('model_provider = "openai"', 'model_provider = "companion_fixture"') + `
[model_providers.companion_fixture]
name = "합성 도구 인식"
base_url = "${mock.url}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
`);
  const executable = await verifyBundle(process.env.COMPANION_CODEX_BUNDLE ?? join(repoRoot, 'out/codex', hostTarget));
  const mcpEnvironment = ['--env', 'ELECTRON_RUN_AS_NODE=1'];
  const commands = code.mcpCommands(command.command, f.directory, process.platform, process.env.COMPANION_MCP_EXECUTABLE ? undefined : command.args[0]);
  const register = (client, path, cliArgs, env) => process.platform === 'win32'
    ? run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(commands[client].replace(new RegExp(`^${client} `), `& '${path.replaceAll("'", "''")}' `) + ' | Out-String; exit $LASTEXITCODE', 'utf16le').toString('base64')], { cwd: workspace, env: { ...env, PATHEXT: process.env.PATHEXT }, windowsHide: true })
    : run(path, cliArgs, { cwd: workspace, env, windowsHide: true });
  const registration = await register('codex', executable, ['mcp', 'add', 'companion', ...mcpEnvironment, '--', command.command, ...args], runtimeEnvironment(home));
  assert.match(registration.stdout, /Added global MCP server|추가/, `${registration.stdout}\n${registration.stderr}`);
  const registered = JSON.parse((await run(executable, ['mcp', 'get', 'companion', '--json'], { cwd: workspace, env: runtimeEnvironment(home), windowsHide: true })).stdout);
  assert.equal(registered.transport.command, command.command);
  rpc = new TestRpc(spawn(executable, ['app-server', '--listen', 'stdio://'], { cwd: workspace, env: runtimeEnvironment(home), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }));
  await rpc.request('initialize', { clientInfo: { name: 'companion_recognition', version: '0.0.0' }, capabilities: { experimentalApi: true } }); rpc.send({ method: 'initialized' });
  const thread = await rpc.request('thread/start', { model: 'companion-fixture', cwd: workspace, approvalPolicy: 'on-request', sandbox: 'read-only' });
  const turn = await rpc.request('turn/start', { threadId: thread.thread.id, input: [{ type: 'text', text: '도구 인식 합성 시험', text_elements: [] }] });
  await rpc.next('turn/completed', (params) => params.turn.id === turn.turn.id);
  const status = await rpc.request('mcpServerStatus/list', {});
  const companion = status.data.find((server) => server.name === 'companion');
  assert.ok(companion); const codexTools = Object.keys(companion.tools);
  assert.ok(codexTools.includes('read_document'), JSON.stringify(companion)); assert.ok(codexTools.includes('search_world')); assert.ok(!codexTools.includes('apply_document_change'));
  await rpc.close(); rpc = null;
  const claudeHome = join(directory, 'claude'); await mkdir(claudeHome);
  const config = join(directory, 'mcp.json');
  const claudeEnv = { ...runtimeEnvironment(claudeHome), CLAUDE_CONFIG_DIR: claudeHome, ANTHROPIC_BASE_URL: mock.url,
    ANTHROPIC_API_KEY: 'synthetic-loopback-only', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
  await register('claude', process.env.COMPANION_CLAUDE_EXECUTABLE, ['mcp', 'add', '--transport', 'stdio', '--scope', 'user', 'companion', ...mcpEnvironment, '--', command.command, ...args], claudeEnv);
  const health = await run(process.env.COMPANION_CLAUDE_EXECUTABLE, ['mcp', 'get', 'companion'], { cwd: workspace, windowsHide: true, env: claudeEnv });
  assert.match(health.stdout, /Connected|연결/);
  await writeFile(config, JSON.stringify({ mcpServers: { companion: { command: command.command, args: registered.transport.args, env: { ELECTRON_RUN_AS_NODE: '1' } } } }));
  const version = (await run(process.env.COMPANION_CLAUDE_EXECUTABLE, ['--version'], { windowsHide: true })).stdout.trim();
  const result = await run(process.env.COMPANION_CLAUDE_EXECUTABLE, ['--bare', '-p', '합성 연결 확인', '--mcp-config', config, '--strict-mcp-config', '--output-format', 'stream-json', '--verbose', '--max-turns', '1', '--no-session-persistence'], {
    cwd: workspace, windowsHide: true, timeout: 45_000, maxBuffer: 4 * 1024 * 1024,
    env: claudeEnv,
  });
  const events = result.stdout.trim().split('\n').map((line) => JSON.parse(line));
  const init = events.find((event) => event.type === 'system' && event.subtype === 'init');
  assert.ok(init?.mcp_servers.some((server) => server.name === 'companion' && server.status === 'connected'));
  const claudeTools = init.tools.filter((name) => name.startsWith('mcp__companion__'));
  assert.ok(claudeTools.includes('mcp__companion__read_document')); assert.ok(claudeTools.includes('mcp__companion__search_world'));
  assert.ok(codexTools.includes('remember')); assert.ok(claudeTools.includes('mcp__companion__list_worlds'));
  const proof = { synthetic: true, packagedExecutable: process.env.COMPANION_MCP_EXECUTABLE ?? null, registration: { codex: true, claude: true },
    codexVersion: '0.164.0', codexTools, claudeVersion: version, claudeTools, actualAnswerQuality: '범위 밖', paidInferenceCalls: 0 };
  if (process.env.COMPANION_EVIDENCE_DIR) { await mkdir(process.env.COMPANION_EVIDENCE_DIR, { recursive: true }); await writeFile(join(process.env.COMPANION_EVIDENCE_DIR, 'local-mcp-clients.json'), JSON.stringify(proof, null, 2)); }
  t.diagnostic(`Codex 0.164.0 도구 ${codexTools.length}개, ${version} 도구 ${claudeTools.length}개, 실제 유료 추론 0회`);
});
