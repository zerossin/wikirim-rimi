import { createElement as h, useState } from 'react';
import type { ChangeEvent } from 'react';
import type { AiPrompt, AiPromptAnswer } from '../contracts/provider.js';
import type { JsonObject, JsonValue } from '../contracts/common.js';

type Form = Extract<AiPrompt, { kind: 'form' | 'provider-request' }>;
interface Props { readonly prompt: Form; readonly onAnswer: (id: string, answer: AiPromptAnswer) => Promise<void> | void }
const object = (value: JsonValue | undefined): JsonObject => value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};

function fieldOptions(schema: JsonObject): readonly JsonValue[] {
  if (Array.isArray(schema.enum)) return schema.enum;
  const values = Array.isArray(schema.oneOf) ? schema.oneOf.map((item) => object(item).const) : [];
  return values.every((value): value is JsonValue => value !== undefined) ? values : [];
}

function initialValue(schema: JsonObject, required: boolean): JsonValue | undefined {
  if (schema.default !== undefined && schema.default !== null) return schema.default;
  if (required && schema.type === 'string' && !fieldOptions(schema).length) return '';
  return undefined;
}

/** 표준 양식은 입력 칸으로, 확장 요청은 원문과 명시적 JSON 회신으로 전달한다. */
export function FormCard({ prompt, onAnswer }: Props) {
  const schema = prompt.kind === 'form' ? prompt.schema : {};
  const fields = Object.entries(object(schema.properties));
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const simple = prompt.kind === 'form' && fields.every(([, field]) => ['string', 'number', 'integer', 'boolean'].includes(String(object(field).type)));
  const [values, setValues] = useState<JsonObject>(() => Object.fromEntries(fields.flatMap(([key, field]) => {
    const value = initialValue(object(field), required.has(key));
    return value === undefined ? [] : [[key, value]];
  })));
  const [json, setJson] = useState('{}');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const answer = async (deny: boolean) => {
    setSending(true); setError('');
    try {
      const response: unknown = deny ? {} : simple ? values : JSON.parse(json);
      if (!deny && (!response || typeof response !== 'object' || Array.isArray(response))) throw new Error();
      await onAnswer(prompt.id, deny ? { decision: 'deny' } : { response: response as JsonObject });
    } catch { setError('입력 내용을 확인하세요.'); }
    finally { setSending(false); }
  };
  return h('article', { className: 'companion-prompt' }, h('h2', null, prompt.kind === 'form' ? '외부 앱의 입력 요청' : 'AI 제공자의 요청'),
    prompt.kind === 'form' ? h('p', { className: 'companion-text' }, `${prompt.server}: ${prompt.message}`)
      : h('pre', null, `${prompt.method}\n${JSON.stringify(prompt.params, null, 2)}`),
    simple ? fields.map(([key, field]) => h(FormField, { key, name: key, schema: object(field), value: values[key],
      required: required.has(key),
      change: (value: JsonValue | undefined) => setValues((old) => {
        const next = { ...old }; if (value === undefined) delete next[key]; else next[key] = value; return next;
      }) })) : h('label', { className: 'companion-form-field' }, '회신 내용 (JSON)', prompt.kind === 'form' && h('pre', null, JSON.stringify(schema, null, 2)),
      h('textarea', { value: json, onChange: (event: ChangeEvent<HTMLTextAreaElement>) => setJson(event.currentTarget.value), autoComplete: 'off', spellCheck: false })),
    error && h('p', { role: 'alert' }, error),
    h('div', { className: 'companion-actions' },
      h('button', { disabled: sending, onClick: () => void answer(false) }, '입력 내용 보내기'),
      h('button', { disabled: sending, onClick: () => void answer(true) }, '거절')));
}

function FormField({ name, schema, value, required, change }: {
  readonly name: string; readonly schema: JsonObject; readonly value: JsonValue | undefined; readonly required: boolean;
  readonly change: (value: JsonValue | undefined) => void;
}) {
  const options = fieldOptions(schema);
  const selected = options.findIndex((option) => option === value);
  const label = `${String(schema.title ?? name)}${required ? ' (필수)' : ''}`;
  if (options.length) return h('label', { className: 'companion-form-field' }, label, h('select', { 'aria-label': label, value: selected < 0 ? '' : String(selected),
    onChange: (event: ChangeEvent<HTMLSelectElement>) => change(event.currentTarget.value === '' ? undefined : options[Number(event.currentTarget.value)]) },
    h('option', { value: '' }, '선택하세요'), options.map((option, index) => h('option', { key: index, value: String(index) }, option === '' ? '빈 문자열' : String(option)))));
  if (schema.type === 'boolean') return h('label', { className: 'companion-form-field' }, label, h('select', { 'aria-label': label, value: value === undefined ? '' : String(value), onChange: (event: ChangeEvent<HTMLSelectElement>) => change(event.currentTarget.value === '' ? undefined : event.currentTarget.value === 'true') },
    h('option', { value: '' }, '선택하세요'), h('option', { value: 'true' }, '예'), h('option', { value: 'false' }, '아니요')));
  const numeric = schema.type === 'number' || schema.type === 'integer';
  return h('label', { className: 'companion-form-field' }, label, h('input', { 'aria-label': label, type: numeric ? 'number' : 'text', value: String(value ?? ''), autoComplete: 'off',
    onChange: (event) => change(numeric ? event.currentTarget.value === '' ? undefined : Number(event.currentTarget.value) : event.currentTarget.value) }),
    typeof schema.description === 'string' && h('span', null, schema.description));
}
