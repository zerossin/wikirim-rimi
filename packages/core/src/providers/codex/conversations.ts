import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProviderTool } from '../../contracts/provider.js';
import { CodexError } from './protocol.js';

export interface ConversationRecord {
  readonly id: string;
  readonly modelId: string;
  readonly instructions: string;
  readonly tools: readonly ProviderTool[];
}

export function validateTools(tools: readonly ProviderTool[]): void {
  const names = new Set<string>();
  for (const tool of tools) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name) || names.has(tool.name)) {
      throw new CodexError('tool-name', '도구 이름이 잘못되었거나 중복되었습니다.');
    }
    names.add(tool.name);
  }
}

export class Conversations {
  constructor(private readonly directory: string) {}

  private path(id: string): string {
    return join(this.directory, createHash('sha256').update(id).digest('hex') + '.json');
  }

  async save(record: ConversationRecord): Promise<void> {
    validateTools(record.tools);
    await mkdir(this.directory, { recursive: true });
    const path = this.path(record.id);
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  }

  async load(id: string): Promise<ConversationRecord> {
    let record: ConversationRecord;
    try { record = JSON.parse(await readFile(this.path(id), 'utf8')) as ConversationRecord; }
    catch { throw new CodexError('unknown-conversation', '이 앱에서 만든 대화를 찾을 수 없습니다.'); }
    if (record.id !== id || typeof record.modelId !== 'string' || typeof record.instructions !== 'string' || !Array.isArray(record.tools)) {
      throw new CodexError('invalid-conversation', '저장된 대화 정보가 잘못되었습니다.');
    }
    validateTools(record.tools);
    return record;
  }

  async remove(id: string): Promise<void> {
    await rm(this.path(id), { force: true });
  }
}
