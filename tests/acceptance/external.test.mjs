import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { createCodexProvider } from '@companion/core';
import { acquire } from '../../scripts/codex/acquire.mjs';
import { createFixture, code } from '../w2/support.mjs';
import { evidence } from './support.mjs';

function openLogin(url) {
  const commands = { win32: ['rundll32.exe', ['url.dll,FileProtocolHandler', url]], darwin: ['open', [url]], linux: ['xdg-open', [url]] };
  const [command, args] = commands[process.platform];
  return new Promise((done, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: 'ignore' });
    child.once('error', reject); child.once('spawn', () => { child.unref(); done(); });
  });
}

test('실제 계정 수용: ChatGPT 로그인·계정 모델·실제 응답·중단·대화 재개', {
  skip: process.env.COMPANION_LIVE_ACCEPTANCE !== '1' && '실제 계정 관문 미실행: COMPANION_LIVE_ACCEPTANCE=1로 별도 실행한다.', timeout: 240_000,
}, async (t) => {
  const target = `${process.platform}-${process.arch}`;
  const runtimeDirectory = resolve(process.env.COMPANION_CODEX_RUNTIME ?? `out/codex/${target}`);
  if (!process.env.COMPANION_CODEX_RUNTIME) await acquire({ target });
  const f = await createFixture({ signedIn: false }); let provider; let application;
  let phase = 'runtime'; let completed = false;
  let loginTimer; let unsubscribeLogin = () => {};
  t.after(() => { clearTimeout(loginTimer); unsubscribeLogin(); });
  t.after(async () => { await evidence('live-attempt', { realChatGpt: true, phase, completed }); });
  t.after(async () => { await application?.close(); await provider?.close(); await f.close(); });
  await f.application.close();
  provider = await createCodexProvider({ runtimeDirectory, dataDirectory: join(f.directory, 'live-ai'), credentialStore: 'ephemeral' });
  assert.equal((await provider.getAuthState()).status, 'signed-out');
  application = new code.WikirimApplication({ ...f.options, provider: async () => provider, open: async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === 'auth.openai.com' || parsed.hostname === 'chatgpt.com') await openLogin(url);
    else await f.options.open(url);
  } });
  await application.initialize();
  const authenticated = new Promise((done, reject) => {
    loginTimer = setTimeout(() => { unsubscribeLogin(); reject(new Error('실제 계정 로그인 미완료: 비밀번호·추가 인증을 자동 입력하지 않습니다.')); }, 90_000);
    unsubscribeLogin = provider.onAuthState((state) => {
      if (state.status !== 'signed-in' && state.status !== 'error') return;
      clearTimeout(loginTimer); unsubscribeLogin();
      if (state.status === 'signed-in') done(); else reject(new Error('실제 계정 인증 실패'));
    });
  });
  t.diagnostic('전용 임시 인증 홈에서 브라우저 로그인을 시작합니다. 계정 정보·로그인 URL은 기록하지 않습니다.');
  phase = 'browser-login';
  await Promise.all([application.loginAi(), authenticated]);
  phase = 'account-models';
  const models = await provider.listModels(); assert.ok(models.length > 0);
  const modelState = await application.getState();
  const modelId = modelState.modelId || models[0].id;
  assert.ok(models.some(({ id }) => id === modelId));
  await application.connectWiki(f.server.origin); await application.selectWorld('1', '1'); await application.synchronize(); await application.newConversation('normal');
  await application.selectModel(modelId);
  const scope = (await application.getState()).scope;
  phase = 'real-response';
  await application.services.sendMessage({ scope, text: '합성 주인공의 정사 설정을 자료에 근거해 한 문장으로 설명해줘.' });
  const first = (await f.memory.listMessages(scope, 100)).at(-1);
  assert.equal(first.role, 'assistant'); assert.ok(first.text.trim()); assert.doesNotMatch(first.text, /\[응답|\[표시할/);
  assert.ok(first.evidence.length > 0);
  const streamed = new Promise((done) => {
    const off = application.services.onMessage((message) => { if (message.role === 'assistant' && message.text.trim()) { off(); done(); } });
  });
  const sending = application.services.sendMessage({ scope, text: '합성 주인공에 관해 새 설정을 가정하고 긴 문장 100개로 설명해줘.' });
  await Promise.race([streamed, sending.then(() => { throw new Error('스트림 조각 없이 응답이 종료됐습니다.'); })]);
  await application.services.interrupt(scope); await sending;
  const interrupted = (await f.memory.listMessages(scope, 100)).at(-1); assert.match(interrupted.text, /응답 중단/);
  phase = 'conversation-resume';
  await application.selectConversation(scope.conversationId);
  await application.services.sendMessage({ scope, text: '방금 중단한 같은 대화를 이어서 합성 자료만 한 문장으로 요약해줘.' });
  const last = (await f.memory.listMessages(scope, 100)).at(-1);
  assert.ok(last.text.trim()); assert.doesNotMatch(last.text, /\[응답|\[표시할/);
  const docs = await f.sync.getDocuments(scope.source);
  for (const item of [...first.evidence, ...last.evidence]) {
    assert.ok(docs.some(({ source }) => JSON.stringify(source) === JSON.stringify(item.source)));
  }
  phase = 'complete'; completed = true;
  await evidence('live-chatgpt', { syntheticWiki: true, realChatGpt: true, authenticated: true, modelCount: models.length, modelId,
    turns: 3, interruption: true, resumedLocalConversation: scope.conversationId,
    answerSha256: [first, last].map(({ text }) => createHash('sha256').update(text).digest('hex')),
    claimCitationAccuracy: '미검증: 별도 평가 담당자의 주장·판·발췌 대조 필요' });
});
