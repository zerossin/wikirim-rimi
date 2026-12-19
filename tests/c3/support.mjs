import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexRpc } from '../../packages/core/dist/providers/codex/rpc.js';
import { CodexProvider } from '../../packages/core/dist/providers/codex/provider.js';
import { Conversations } from '../../packages/core/dist/providers/codex/conversations.js';

export const turn = (id, status = 'inProgress', error = null) => ({ id, status, items: [], error });
export const model = (id, hidden = false) => ({ id: `catalog-${id}`, model: id, displayName: `합성 ${id}`, hidden,
  description: '합성 모델', isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [] });
export const tool = { name: 'lookup_fixture', description: '합성 문서 조회', inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false } };
export const input = { modelId: 'synthetic-model', instructions: '합성 대화 지침', tools: [tool] };

export function threadResult(id, cwd) {
  return { thread: { id, cliVersion: '0.164.0', createdAt: 1, updatedAt: 1, cwd, ephemeral: false, modelProvider: 'openai',
    preview: '', projectId: null, sessionId: 'synthetic-session', source: 'appServer', status: { type: 'idle' }, turns: [] },
  model: input.modelId, modelProvider: 'openai', approvalPolicy: 'never', approvalsReviewer: 'user', cwd, sandbox: { type: 'readOnly' } };
}

export class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  messages = [];
  handler = () => {};
  killed = false;

  constructor() {
    super();
    let buffer = '';
    this.stdin.on('data', bytes => {
      buffer += bytes;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const message = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        this.messages.push(message);
        this.handler(message);
      }
    });
  }

  send(...messages) { this.stdout.write(messages.map(message => JSON.stringify(message) + '\n').join('')); }
  result(message, result) { this.send({ id: message.id, result }); }
  notify(method, params) { this.send({ method, params }); }
  kill() {
    if (this.killed) return true;
    this.killed = true;
    queueMicrotask(() => { this.stdout.end(); this.stderr.end(); this.emit('close', 0); });
    return true;
  }
}

export async function setup(t, { loginTimeout = 600_000, requestTimeout = 1000 } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'companion-c3-'));
  const child = new FakeChild();
  const rpc = new CodexRpc(child, requestTimeout);
  const provider = new CodexProvider(rpc, directory, new Conversations(join(directory, 'conversations')), loginTimeout);
  let threadCount = 0;
  const state = { account: null, loginId: 'synthetic-login' };
  const defaults = message => {
    switch (message.method) {
      case 'account/read': child.result(message, { account: state.account, requiresOpenaiAuth: true }); break;
      case 'account/login/start': child.result(message, message.params.type === 'chatgpt' ?
        { type: 'chatgpt', loginId: state.loginId, authUrl: 'https://auth.openai.com/authorize?synthetic=1' } :
        { type: 'chatgptDeviceCode', loginId: state.loginId, verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'TEST-1234' }); break;
      case 'account/login/cancel': child.result(message, { status: 'canceled' }); break;
      case 'account/logout': state.account = null; child.result(message, {}); break;
      case 'model/list': child.result(message, { data: [model('synthetic-model')], nextCursor: null }); break;
      case 'thread/start': child.result(message, threadResult(`synthetic-thread-${++threadCount}`, directory)); break;
      case 'thread/resume': child.result(message, threadResult(message.params.threadId, directory)); break;
      case 'turn/start': child.result(message, { turn: turn('synthetic-turn') }); break;
      case 'turn/interrupt': child.result(message, {}); child.notify('turn/completed', { threadId: message.params.threadId, turn: turn(message.params.turnId, 'interrupted') }); break;
      case 'account/rateLimits/read': child.result(message, { rateLimits: { primary: { usedPercent: 25, windowDurationMins: 60, resetsAt: 1 } } }); break;
    }
  };
  child.handler = defaults;
  t.after(async () => { await provider.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, child, rpc, provider, state, defaults };
}

export const delta = (threadId, turnId, text) => ({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'synthetic-item', delta: text } });
export const finished = (threadId, turnId, status = 'completed', error = null) => ({ method: 'turn/completed', params: { threadId, turn: turn(turnId, status, error) } });
export const call = (id, threadId, turnId, overrides = {}) => ({ id, method: 'item/tool/call',
  params: { threadId, turnId, callId: `call-${id}`, tool: tool.name, arguments: { key: 'synthetic' }, ...overrides } });

export function nextState(provider, predicate) {
  return new Promise(resolve => { const off = provider.onAuthState(state => { if (predicate(state)) { off(); resolve(state); } }); });
}

export const flush = () => new Promise(resolve => setImmediate(resolve));
