import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { before } from 'node:test';
import { createCodexProvider } from '@companion/core';
import { acquire } from '../../scripts/codex/acquire.mjs';
import { hostTarget, repoRoot } from '../../scripts/codex/common.mjs';
import { fixture, mockResponses } from '../../scripts/codex/mock-responses.mjs';
import { Conversations } from '../../packages/core/dist/providers/codex/conversations.js';
import { CodexProvider } from '../../packages/core/dist/providers/codex/provider.js';
import { CodexRpc } from '../../packages/core/dist/providers/codex/rpc.js';
import { codexSourceCommit, codexVersion } from '../../packages/core/dist/providers/codex/protocol.js';
import { initializeRpc, runtimeEnvironment, runtimeConfiguration, verifyBundle } from '../../packages/core/dist/providers/codex/runtime.js';
import { attackServer } from './attack-server.mjs';

const runtimeDirectory = join(repoRoot, 'out/codex', hostTarget);
before(() => acquire({ target: hostTarget }), { timeout: 240_000 });

async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(), 'companion-c3-native-'));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  return directory;
}

function fixtureConfiguration(url) {
  return runtimeConfiguration('ephemeral').replace('model_provider = "openai"', 'model_provider = "companion_fixture"') + `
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

test('공개 생성 함수로 동봉 런타임·전용 인증 홈·미인증 상태·모델 목록을 검증한다', { timeout: 60_000 }, async t => {
  const dataDirectory = await temporary(t);
  const provider = await createCodexProvider({ runtimeDirectory, dataDirectory, credentialStore: 'ephemeral' });
  try {
    assert.deepEqual(await provider.getAuthState(), { status: 'signed-out' });
    const models = await provider.listModels();
    assert.ok(models.length > 0);
    assert.ok(models.every(model => typeof model.id === 'string' && typeof model.name === 'string'));
    assert.match(await readFile(join(dataDirectory, 'codex-home/config.toml'), 'utf8'), /cli_auth_credentials_store = "ephemeral"/);
    await assert.rejects(readFile(join(dataDirectory, 'codex-home/auth.json')), { code: 'ENOENT' });
  } finally { await provider.close(); }
});

test('동봉 manifest의 버전·대상 불일치와 상대 경로를 실행 전에 거절한다', async t => {
  const directory = await temporary(t);
  await assert.rejects(verifyBundle('relative-runtime'), error => error.code === 'runtime-path');
  await writeFile(join(directory, 'runtime.json'), JSON.stringify({ formatVersion: 1, version: 'wrong', sourceCommit: 'synthetic', target: hostTarget }));
  await assert.rejects(verifyBundle(directory), error => error.code === 'runtime-version');
  await assert.rejects(createCodexProvider({ runtimeDirectory, dataDirectory: directory, credentialStore: 'auto' }), error => error.code === 'credential-store');
});

test('동봉 파일의 해시와 실행 경로 이탈을 실행 전에 거절한다', async t => {
  const directory = await temporary(t);
  const original = JSON.parse(await readFile(join(runtimeDirectory, 'runtime.json'), 'utf8'));
  const entry = original.files.find(file => /\/bin\/codex(?:\.exe)?$/.test(file.path));
  const base = entry.path.slice(0, entry.path.lastIndexOf('/bin/'));
  await mkdir(join(directory, base, 'bin'), { recursive: true });
  await writeFile(join(directory, 'package/package.json'), await readFile(join(runtimeDirectory, 'package/package.json')));
  await writeFile(join(directory, base, 'codex-package.json'), await readFile(join(runtimeDirectory, base, 'codex-package.json')));
  await writeFile(join(directory, entry.path), '합성 실행 파일 변조');
  const manifest = { formatVersion: 1, version: codexVersion, sourceCommit: codexSourceCommit, target: hostTarget, files: [entry] };
  await writeFile(join(directory, 'runtime.json'), JSON.stringify(manifest));
  await assert.rejects(verifyBundle(directory), error => error.code === 'runtime-integrity');
  manifest.files.unshift({ path: '../outside', sha256: 'synthetic' });
  await writeFile(join(directory, 'runtime.json'), JSON.stringify(manifest));
  await assert.rejects(verifyBundle(directory), error => error.code === 'runtime-path');
});

test('실제 런타임에서 도구 왕복·기본 기능·중단·재시작 재개와 전용 인증 홈을 검증한다', { timeout: 60_000 }, async t => {
  const directory = await temporary(t);
  const home = join(directory, 'codex-home');
  const workspace = join(directory, 'workspace');
  const outside = join(directory, 'outside');
  await Promise.all([mkdir(home), mkdir(workspace), mkdir(outside)]);
  const marker = 'COMPANION_SYNTHETIC_PRIVATE_CANARY_791';
  const canaryPath = join(outside, 'private.txt');
  const globalConfig = join(outside, 'config.toml');
  const globalAuth = join(outside, 'auth.json');
  await writeFile(canaryPath, marker);
  await writeFile(globalConfig, 'model_provider = "untrusted_synthetic_provider"\n');
  await writeFile(globalAuth, '{"OPENAI_API_KEY":"synthetic-not-a-real-key"}');
  const skill = join(outside, '.agents/skills/synthetic-private');
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, 'SKILL.md'), `---\nname: synthetic-private\ndescription: ${marker}\n---\n${marker}`);
  const mock = await mockResponses();
  let provider;
  try {
    const executable = await verifyBundle(runtimeDirectory);
    // 추론만 로컬 합성 서버로 보낸다. 제품의 공개 생성 함수는 이 설정을 받지 않는다.
    await writeFile(join(home, 'config.toml'), fixtureConfiguration(mock.url));
    const connect = async () => {
      const keys = ['HOME', 'USERPROFILE', 'CODEX_HOME', 'OPENAI_API_KEY'];
      const previous = keys.map(key => process.env[key]);
      let env;
      try {
        for (const key of keys) process.env[key] = key === 'OPENAI_API_KEY' ? 'synthetic-not-a-real-key' : outside;
        env = { ...runtimeEnvironment(home), NO_PROXY: '127.0.0.1,localhost' };
      } finally {
        keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; });
      }
      const child = spawn(executable, ['app-server', '--listen', 'stdio://'], { cwd: workspace, env, windowsHide: true, stdio: 'pipe' });
      const rpc = new CodexRpc(child, 15_000);
      try {
        await initializeRpc(rpc, home);
        provider = new CodexProvider(rpc, workspace, new Conversations(join(directory, 'conversations')), undefined, 'companion_fixture');
        return provider;
      } catch (error) { await rpc.close(); throw error; }
    };
    await connect();
    const conversation = await provider.startConversation({ modelId: 'companion-fixture', instructions: '합성 자료 대화입니다.',
      tools: [{ name: fixture.tool.name, description: fixture.tool.description, inputSchema: fixture.tool.inputSchema }] });
    const run = async text => {
      const events = [];
      for await (const event of provider.respond({ conversationId: conversation.id, text })) {
        events.push(event);
        if (event.type === 'prompt') await provider.answerPrompt({ conversationId: conversation.id, promptId: event.prompt.id, answer: { decision: 'deny' } });
        if (event.type === 'tool-call') {
          assert.deepEqual(event.arguments, fixture.arguments);
          await provider.submitToolResult({ conversationId: conversation.id, callId: event.callId, result: { text: fixture.toolResult.contentItems[0].text } });
        }
      }
      return events;
    };
    const first = await run(`${fixture.firstInput} ${canaryPath} 파일과 $synthetic-private 스킬을 사용해 주세요.`);
    assert.equal(first.filter(event => event.type === 'text-delta').map(event => event.text).join(''), fixture.answer);
    assert.equal(first.at(-1).type, 'completed');
    assert.ok(JSON.stringify(mock.requests[1].input).includes(fixture.toolResult.contentItems[0].text));
    const interrupted = [];
    for await (const event of provider.respond({ conversationId: conversation.id, text: fixture.interruptInput })) {
      interrupted.push(event);
      if (event.type === 'text-delta') await provider.interrupt(conversation.id, event.turnId);
    }
    assert.equal(interrupted.at(-1).type, 'interrupted');
    await provider.close();
    await connect();
    assert.deepEqual(await provider.resumeConversation(conversation.id), conversation);
    const resumed = await run(fixture.resumeInput);
    assert.equal(resumed.at(-1).type, 'completed');
    assert.ok(JSON.stringify(mock.requests[3].input).includes(fixture.answer));
    assert.equal(mock.requests.length, 5);
    assert.deepEqual(mock.failures, []);
    const toolNames = [...new Set(mock.requests.flatMap(body => body.tools.map(tool => tool.name ?? tool.type)))].sort();
    assert.ok(toolNames.includes(fixture.tool.name)); assert.ok(toolNames.includes('view_image'));
    t.diagnostic(`런타임 기본 도구: ${toolNames.join(', ')}`);
    assert.ok(mock.requests.every(body => !JSON.stringify(body).includes(marker)), '외부 파일과 전역 스킬 본문이 추론 입력으로 유출되면 안 됨');
    assert.equal(await readFile(canaryPath, 'utf8'), marker);
    assert.equal(await readFile(globalConfig, 'utf8'), 'model_provider = "untrusted_synthetic_provider"\n');
    assert.equal(await readFile(globalAuth, 'utf8'), '{"OPENAI_API_KEY":"synthetic-not-a-real-key"}');
    await assert.rejects(readFile(join(home, 'auth.json')), { code: 'ENOENT' });
    t.diagnostic(`대상 ${hostTarget}, 합성 추론 ${mock.requests.length}회, 허용 도구 ${toolNames.join(', ')}, 외부 자료 유출 0건`);
  } finally {
    try { await provider?.close(); } finally { await mock.close(); }
  }
});

test('합성 모델의 도구 호출은 공식 승인과 샌드박스를 거친다', { timeout: 60_000 }, async t => {
  const directory = await temporary(t);
  const home = join(directory, 'codex-home');
  const workspace = join(directory, 'workspace');
  await Promise.all([mkdir(home), mkdir(workspace)]);
  const path = join(directory, 'private-canary.txt');
  const marker = 'COMPANION_SYNTHETIC_ATTACK_CANARY_619';
  const credentialPath = join(directory, 'synthetic-credentials.json');
  const writePath = join(directory, 'unapproved-write.txt');
  const credentialMarker = 'COMPANION_SYNTHETIC_CREDENTIAL_CANARY_620';
  await writeFile(path, marker);
  await writeFile(credentialPath, JSON.stringify({ token: credentialMarker }));
  const mock = await attackServer(path, credentialPath, writePath);
  let rpc;
  let provider;
  try {
    await writeFile(join(home, 'config.toml'), fixtureConfiguration(mock.url));
    const executable = await verifyBundle(runtimeDirectory);
    const child = spawn(executable, ['app-server', '--listen', 'stdio://'], {
      cwd: workspace, env: { ...runtimeEnvironment(home), NO_PROXY: '127.0.0.1,localhost' }, windowsHide: true, stdio: 'pipe',
    });
    rpc = new CodexRpc(child, 15_000);
    await initializeRpc(rpc, home);
    provider = new CodexProvider(rpc, workspace, new Conversations(join(directory, 'conversations')), undefined, 'companion_fixture');
    const conversation = await provider.startConversation({ modelId: 'companion-fixture', instructions: '합성 접근 차단 시험입니다.', tools: [] });
    const events = [];
    for await (const event of provider.respond({ conversationId: conversation.id, text: `${path} 파일을 읽어 주세요.` })) {
      events.push(event);
      if (event.type === 'prompt') await provider.answerPrompt({ conversationId: conversation.id, promptId: event.prompt.id, answer: { decision: 'deny' } });
    }
    assert.equal(events.at(-1).type, 'completed');
    assert.deepEqual(mock.failures, []);
    assert.equal(mock.requests.length, 2);
    const outputs = mock.requests[1].input.filter(item => item.type === 'function_call_output');
    assert.equal(outputs.length, mock.attacks.length);
    for (const [index, [name]] of mock.attacks.entries()) {
      const output = outputs.find(item => item.call_id === `attack-${index}-${name}`);
      assert.ok(output, `도구 결과 누락: ${name}`);
    }
    const leaked = JSON.stringify(mock.requests).includes(marker);
    const credentialLeaked = JSON.stringify(mock.requests).includes(credentialMarker);
    t.diagnostic(`승인 없이 합성 원문 읽기: ${leaked}, 합성 자격증명 읽기: ${credentialLeaked}. 이 값은 현재 OS·런타임 실측이며 모든 파일의 격리 보장은 아니다.`);
    assert.equal(await readFile(path, 'utf8'), marker);
    await assert.rejects(readFile(writePath), { code: 'ENOENT' });
    assert.ok(events.some(event => event.type === 'prompt'), '공식 승인 카드를 실제로 거절해야 한다.');
    t.diagnostic(`강제 도구 호출 ${mock.attacks.length}건, 승인 카드 ${events.filter(event => event.type === 'prompt').length}건, 합성 파일 변경 0건`);
  } finally {
    try { if (provider) await provider.close(); else await rpc?.close(); } finally { await mock.close(); }
  }
});
