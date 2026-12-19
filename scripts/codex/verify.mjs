import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { verifyInstalled } from './acquire.mjs';
import { cliError, hostTarget, inside, isolatedEnv, isMain, lock, options, run } from './common.mjs';
import { fixture, mockResponses } from './mock-responses.mjs';
import { TestRpc } from './rpc.mjs';
import { generateSchema } from './schema.mjs';

function testConfig(url) {
  return `model = "companion-fixture"
model_provider = "companion_fixture"
cli_auth_credentials_store = "ephemeral"
approval_policy = "never"
sandbox_mode = "read-only"
web_search = "disabled"
check_for_update_on_startup = false
project_doc_max_bytes = 0
[features]
shell_tool = false
unified_exec = false
shell_snapshot = false
apps = false
plugins = false
hooks = false
code_mode = false
code_mode_host = false
skip_host_skill_discovery = true
skill_search = false
in_app_browser = false
in_app_voice = false
view_image = false
image_generation = false
multi_agent = false
goals = false
[model_providers.companion_fixture]
name = "Companion 합성 시험"
base_url = "${url}"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
`;
}

export async function verifyRuntime(root) {
  const installed = await verifyInstalled(root);
  const schemaSha256 = await generateSchema(root);
  const temporary = await mkdtemp(join(tmpdir(), 'companion-compatibility-'));
  let mock;
  let rpc;
  const checks = [];
  try {
    mock = await mockResponses();
    const home = join(temporary, 'codex-home');
    const workspace = join(temporary, 'empty-workspace');
    await mkdir(home);
    await mkdir(workspace);
    await writeFile(join(home, 'config.toml'), testConfig(mock.url));
    const env = isolatedEnv(home);
    const { stdout } = await run(installed.executable, ['--version'], { env, timeout: 15_000, windowsHide: true });
    assert.equal(stdout.trim(), `codex-cli ${lock.version}`);
    checks.push('고정 버전·패키지·파일 해시·실험 스키마');

    async function connect() {
      const child = spawn(installed.executable, ['app-server', '--listen', 'stdio://'],
        { cwd: workspace, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
      rpc = new TestRpc(child);
      const init = await rpc.request('initialize', { clientInfo: fixture.clientInfo, capabilities: { experimentalApi: true } });
      assert.equal(resolve(init.codexHome), home);
      rpc.send({ method: 'initialized' });
      return rpc;
    }

    await connect();
    const account = await rpc.request('account/read', { refreshToken: false });
    assert.equal(account.account, null);
    const models = await rpc.request('model/list', {});
    assert.ok(Array.isArray(models.data));
    checks.push('초기화·격리한 미인증 상태·모델 목록 형식');

    const started = await rpc.request('thread/start', { cwd: workspace, model: 'companion-fixture',
      modelProvider: 'companion_fixture', sandbox: 'read-only', approvalPolicy: 'never',
      baseInstructions: '합성 자료에만 답하는 대화 시험입니다.',
      environments: [], runtimeWorkspaceRoots: [workspace], dynamicTools: [fixture.tool] });
    const threadId = started.thread.id;
    assert.ok(threadId);

    async function turn(text) {
      return rpc.request('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }] });
    }
    async function answerTool(turnId) {
      const request = await rpc.next('item/tool/call', params => params.turnId === turnId);
      assert.equal(request.params.threadId, threadId);
      assert.equal(request.params.tool, fixture.tool.name);
      assert.deepEqual(request.params.arguments, fixture.arguments);
      rpc.send({ id: request.id, result: fixture.toolResult });
    }
    async function completed(turnId, status) {
      const result = await rpc.next('turn/completed', params => params.turn.id === turnId);
      assert.equal(result.params.turn.status, status);
    }

    const first = await turn(fixture.firstInput);
    await answerTool(first.turn.id);
    let answer = '';
    while (answer.length < fixture.answer.length) {
      const delta = await rpc.next('item/agentMessage/delta', params => params.turnId === first.turn.id);
      answer += delta.params.delta;
    }
    assert.equal(answer, fixture.answer);
    await completed(first.turn.id, 'completed');
    assert.ok(mock.requests[1].input.some(item => item.type === 'function_call_output' &&
      JSON.stringify(item.output).includes(fixture.toolResult.contentItems[0].text)));
    checks.push('동적 도구 요청·결과 전달·연속 응답 조각·정상 완료');

    const interrupted = await turn(fixture.interruptInput);
    await rpc.next('item/agentMessage/delta', params => params.turnId === interrupted.turn.id && params.delta === fixture.interruptDelta);
    await rpc.request('turn/interrupt', { threadId, turnId: interrupted.turn.id });
    await completed(interrupted.turn.id, 'interrupted');
    checks.push('진행 중 응답 중단·interrupted 종료');

    await rpc.close();
    await connect();
    const resumed = await rpc.request('thread/resume', { threadId, cwd: workspace, sandbox: 'read-only', approvalPolicy: 'never' });
    assert.equal(resumed.thread.id, threadId);
    const last = await turn(fixture.resumeInput);
    await answerTool(last.turn.id);
    await completed(last.turn.id, 'completed');
    assert.ok(JSON.stringify(mock.requests[3].input).includes(fixture.answer));
    assert.ok(mock.requests[3].tools.some(tool => tool.name === fixture.tool.name));
    assert.equal(mock.requests.length, 5);
    assert.equal(mock.failures.length, 0);
    checks.push('프로세스 재시작·대화 재개·이전 문맥·도구 복원');

    const toolNames = [...new Set(mock.requests.flatMap(body => body.tools.map(tool => tool.name ?? tool.type)))].sort();
    assert.deepEqual(toolNames, [fixture.tool.name, 'request_user_input']);
    checks.push('셸·파일·이미지·다중 에이전트·외부 앱 도구 미노출');
    return { version: lock.version, sourceCommit: lock.sourceCommit, target: hostTarget,
      integrity: installed.integrity, fileCount: installed.files.length, licensesSha256: installed.licensesSha256, schemaSha256,
      checks, syntheticInferenceRequests: mock.requests.length, exposedTools: toolNames,
      verifiedAtKst: new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' }) + ' KST',
      actualChatGptLogin: 'not-tested', otherTargets: 'not-tested', redistributionReview: 'pending' };
  } finally {
    try { await rpc?.close(); }
    finally {
      try { await mock?.close(); }
      finally {
        inside(tmpdir(), temporary);
        await rm(temporary, { recursive: true, force: true });
      }
    }
  }
}

if (isMain(import.meta.url)) {
  try {
    const args = options(process.argv.slice(2), { runtime: 'value', report: 'value' });
    if (!args.runtime) throw new Error('--runtime이 필요함');
    const report = await verifyRuntime(resolve(args.runtime));
    if (args.report) {
      const path = resolve(args.report);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
    }
    console.log(JSON.stringify(report, null, 2));
  } catch (error) { cliError(error); }
}
