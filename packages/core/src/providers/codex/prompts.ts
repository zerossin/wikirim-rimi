import type { JsonObject, JsonValue } from '../../contracts/common.js';
import type { AiFileChange, AiPrompt, AiPromptAnswer } from '../../contracts/provider.js';
import { CodexError } from './protocol.js';
import { Ajv } from 'ajv';
import { Ajv2020 } from 'ajv/dist/2020.js';

const commandApproval = 'item/commandExecution/requestApproval';
const fileApproval = 'item/fileChange/requestApproval';
const permissionsApproval = 'item/permissions/requestApproval';
const userInput = 'item/tool/requestUserInput';
const elicitation = 'mcpServer/elicitation/request';
export const promptMethods: ReadonlySet<string> = new Set([commandApproval, fileApproval, permissionsApproval, userInput, elicitation]);

// 카드 하나가 응답 대기열을 넘치지 않게 표시 내용만 줄인다. 실행 대상은 제공자가 가진 원본 그대로다.
const cardLimit = 256 * 1024;

export interface PendingPrompt {
  readonly requestId: string | number;
  readonly method: string;
  readonly prompt: AiPrompt;
  readonly permissions?: JsonValue;
}

interface PromptParams {
  command?: string | null; cwd?: string | null; reason?: string | null; itemId?: string; grantRoot?: string | null;
  availableDecisions?: readonly unknown[] | null; networkApprovalContext?: { host: string; protocol: string } | null;
  permissions?: JsonValue; questions?: readonly RawQuestion[];
  serverName?: string; message?: string; url?: string; mode?: string; requestedSchema?: JsonObject;
  title?: string; description?: string;
}
interface RawQuestion { id: string; header: string; question: string; options?: readonly { label: string; description: string }[] | null; isOther?: boolean; isSecret?: boolean }

const optional = <K extends string>(key: K, value: string | null | undefined) => (value ? { [key]: value } : {}) as { [P in K]?: string };

function clip(text: string, room: number): { text: string; omitted: boolean } {
  return text.length > room ? { text: text.slice(0, room), omitted: true } : { text, omitted: false };
}

function clipChanges(changes: readonly AiFileChange[]): { changes: readonly AiFileChange[]; omitted: boolean } {
  let room = cardLimit;
  let omitted = false;
  const kept = changes.map((change) => {
    const part = clip(change.diff, Math.max(0, room));
    room -= part.text.length;
    omitted ||= part.omitted;
    return { ...change, diff: part.text };
  });
  return { changes: kept, omitted };
}

/** 공식 요청은 사용자에게 전달한다. 모르는 형식도 조용히 버리지 않는다. */
export function readPrompt(method: string, id: string, params: PromptParams, changes: ReadonlyMap<string, readonly AiFileChange[]>): AiPrompt {
  if (method === commandApproval) return commandPrompt(id, params);
  if (method === fileApproval) {
    const shown = clipChanges(changes.get(params.itemId ?? '') ?? []);
    return { id, kind: 'file-change', changes: shown.changes, omitted: shown.omitted, allowForSession: true,
      ...optional('grantRoot', params.grantRoot), ...optional('reason', params.reason) };
  }
  if (method === permissionsApproval) {
    return { id, kind: 'permissions', permissions: JSON.stringify(params.permissions ?? {}, null, 2), cwd: params.cwd ?? '', allowForSession: true, ...optional('reason', params.reason) };
  }
  if (method === userInput) {
    return { id, kind: 'question', questions: (params.questions ?? []).map((question) => ({ id: question.id, header: question.header, question: question.question,
      options: question.options ?? [], allowOther: question.isOther === true || !question.options?.length, secret: question.isSecret === true })) };
  }
  return method === elicitation ? externalPrompt(id, params) : { id, kind: 'provider-request', method, params: params as JsonObject };
}

function commandPrompt(id: string, params: PromptParams): AiPrompt {
  const shown = clip(params.command ?? '', cardLimit);
  const network = params.networkApprovalContext;
  return { id, kind: 'command', command: shown.text, omitted: shown.omitted, allowForSession: params.availableDecisions?.includes('acceptForSession') === true,
    ...optional('cwd', params.cwd), ...optional('reason', params.reason), ...optional('network', network ? `${network.protocol}://${network.host}` : null) };
}

function externalPrompt(id: string, params: PromptParams): AiPrompt {
  if (params.mode === 'url') return { id, kind: 'external-app', server: params.serverName ?? '', message: params.message ?? '', ...optional('url', params.url) };
  if (['form', 'openai/form', 'openaiForm'].includes(params.mode ?? '') && params.requestedSchema && typeof params.requestedSchema === 'object' && !Array.isArray(params.requestedSchema)) {
    return { id, kind: 'form', server: params.serverName ?? '', message: params.message ?? '', schema: params.requestedSchema };
  }
  // 장치 증명은 호스트가 위조하지 않는다. 본인 확인 원문과 사용자 제공 증명을 전달한다.
  return { id, kind: 'provider-request', method: elicitation, params: params as JsonObject };
}

export function declineReply(method: string): JsonObject {
  if (method === permissionsApproval) return { permissions: {} };
  if (method === userInput) return { answers: {} };
  if (method === elicitation) return { action: 'decline', content: null };
  return { decision: 'decline' };
}

const invalidAnswer = () => new CodexError('invalid-answer', '요청에 맞지 않는 답입니다.');

function questionReply(prompt: Extract<AiPrompt, { kind: 'question' }>, answer: AiPromptAnswer): JsonObject {
  if (!('answers' in answer)) throw invalidAnswer();
  const ids = new Set(prompt.questions.map((question) => question.id));
  const entries = Object.entries(answer.answers);
  if (entries.some(([id, values]) => !ids.has(id) || !Array.isArray(values) || values.some((value) => typeof value !== 'string'))) throw invalidAnswer();
  return { answers: Object.fromEntries(entries.map(([id, values]) => [id, { answers: [...values] }])) };
}

function allowsSession(prompt: AiPrompt): boolean {
  return 'allowForSession' in prompt && prompt.allowForSession;
}

function responseReply(pending: PendingPrompt, response: JsonObject): JsonObject {
  const { prompt, method } = pending;
  if (!response || typeof response !== 'object' || Array.isArray(response)) throw invalidAnswer();
  if (prompt.kind === 'form') {
    const options = { strict: false, logger: false, validateFormats: false } as const;
    const ajv = String(prompt.schema.$schema ?? '').includes('2020-12') ? new Ajv2020(options) : new Ajv(options);
    if (!ajv.validate(prompt.schema, response)) throw invalidAnswer();
    return { action: 'accept', content: response };
  }
  if (prompt.kind !== 'provider-request') throw invalidAnswer();
  return method === elicitation ? { action: 'accept', content: response } : response;
}

export function promptReply(pending: PendingPrompt, answer: AiPromptAnswer): JsonObject {
  const { prompt, method } = pending;
  if (prompt.kind === 'question') return questionReply(prompt, answer);
  if ('response' in answer) return responseReply(pending, answer.response);
  if (!('decision' in answer) || !['allow', 'allow-for-session', 'deny'].includes(answer.decision)) throw invalidAnswer();
  const { decision } = answer;
  if (decision === 'allow-for-session' && !allowsSession(prompt)) throw invalidAnswer();
  if (decision === 'deny') return declineReply(method);
  if (prompt.kind === 'form' || prompt.kind === 'provider-request') throw invalidAnswer();
  if (method === permissionsApproval) return { permissions: pending.permissions ?? {}, scope: decision === 'allow' ? 'turn' : 'session' };
  if (method === elicitation) return prompt.kind === 'external-app' && prompt.url ? { action: 'accept' } : { action: 'accept', content: {} };
  return { decision: decision === 'allow' ? 'accept' : 'acceptForSession' };
}
