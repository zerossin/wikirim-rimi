import { Ajv } from 'ajv';
import schema from './schema/0.164.0.json' with { type: 'json' };

export const codexVersion = schema['x-companion'].version;
export const codexSourceCommit = schema['x-companion'].sourceCommit;
type Direction = keyof typeof schema['x-companion']['methods'];

export class CodexError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

// 상류의 추가 필드 규칙은 보존한다. 인증·도구 권한은 검증 이후 별도로 제한한다.
export class Protocol {
  // 상류 스키마의 숫자 형식 이름은 검사하지 않고 통과시키며, x-companion 같은 확장 키워드도 허용한다.
  private readonly ajv = new Ajv({
    strict: false, logger: false,
    formats: Object.fromEntries(['uint', 'int64', 'int32', 'uint64', 'uint32', 'uint16'].map((name) => [name, true])),
  });

  constructor() { this.ajv.addSchema(schema, 'codex'); }

  has(direction: Direction, method: string): boolean {
    return Object.hasOwn(schema['x-companion'].methods[direction], method);
  }

  validate(direction: Direction, method: string, slot: number, value: unknown): void {
    const methods: Record<string, readonly (string | null)[]> = schema['x-companion'].methods[direction];
    const ref = methods[method]?.[slot];
    if (ref === null && value === undefined) return;
    if (!ref) throw new CodexError('unsupported-method', '지원하지 않는 프로토콜 메서드입니다.');
    const validate = this.ajv.getSchema(`codex${ref}`);
    if (!validate?.(value)) throw new CodexError('invalid-protocol', `프로토콜 형식이 맞지 않습니다: ${method}`);
  }
}

export function aborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CodexError('aborted', '작업을 취소했습니다.');
}
