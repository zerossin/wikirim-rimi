import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SafeStorage } from 'electron';
import type { SourceScope } from '../contracts/common.js';
import { scopeOf, text } from './validation.js';

export interface SecretKey {
  readonly scope: SourceScope;
  readonly name: 'mcp-token' | 'sync-key' | 'rimi-api' | 'rimi-chatgpt';
}

export interface SecretStore {
  /** 메모리 모드는 이번 실행에만 유지되며 재시작 후 재연결이 필요하다. */
  readonly persistence: 'encrypted' | 'memory';
  get(key: SecretKey): Promise<string | undefined>;
  set(key: SecretKey, value: string): Promise<void>;
  delete(key: SecretKey): Promise<void>;
  clearMemory(): Promise<void>;
}

function keyId(key: SecretKey): string {
  if (key.name !== 'mcp-token' && key.name !== 'sync-key' && key.name !== 'rimi-api' && key.name !== 'rimi-chatgpt') throw new Error('지원하지 않는 비밀입니다.');
  const source = scopeOf({ source: key.scope, conversationId: '_', modeId: '_', branchId: '_' }).source;
  return createHash('sha256').update(JSON.stringify([source, key.name])).digest('hex');
}

/** main 전용. 디렉터리는 createCompanionSecretStore가 userData 아래로 고정한다. */
export async function createSecretStore(directory: string, safe: Pick<SafeStorage,
  'isAsyncEncryptionAvailable' | 'encryptStringAsync' | 'decryptStringAsync'>, platform: NodeJS.Platform): Promise<SecretStore> {
  // Electron 45는 Linux 비동기 키 제공자의 보안 수준을 조회하는 API가 없다.
  // 동기 getSelectedStorageBackend 결과로 비동기 제공자를 추정하지 않는다.
  let persistent = false;
  try { persistent = (platform === 'win32' || platform === 'darwin') && await safe.isAsyncEncryptionAvailable(); } catch { /* 메모리로 시작한다. */ }
  const memory = new Map<string, string>();
  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(operation: () => Promise<T>): Promise<T> {
    const next = queue.then(operation);
    queue = next.catch(() => {});
    return next;
  }
  async function available() {
    if (!await safe.isAsyncEncryptionAvailable()) throw new Error('보안 저장소를 사용할 수 없습니다. 다시 연결해 주세요.');
  }
  async function persist(id: string, value: string) {
    await available();
    const encrypted = await safe.encryptStringAsync(value);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, `${id}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, encrypted, { mode: 0o600, flag: 'wx' });
      await rename(temporary, join(directory, id));
    } finally {
      await rm(temporary, { force: true });
    }
  }
  return {
    persistence: persistent ? 'encrypted' : 'memory',
    get(key) {
      const id = keyId(key);
      return serial(async () => {
        if (!persistent) return memory.get(id);
        await available();
        let encrypted: Buffer;
        try { encrypted = await readFile(join(directory, id)); } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
          throw new Error('저장된 연결을 읽을 수 없습니다.');
        }
        try {
          const decrypted = await safe.decryptStringAsync(encrypted);
          if (decrypted.shouldReEncrypt) await persist(id, decrypted.result);
          return decrypted.result;
        } catch {
          throw new Error('저장된 연결을 열 수 없습니다. 다시 연결해 주세요.');
        }
      });
    },
    set(key, value) {
      const id = keyId(key);
      const secret = text(value, 65_536);
      return serial(async () => {
        if (!persistent) { memory.set(id, secret); return; }
        try { await persist(id, secret); } catch {
          throw new Error('연결을 안전하게 저장할 수 없습니다.');
        }
      });
    },
    delete(key) {
      const id = keyId(key);
      return serial(async () => {
        memory.delete(id);
        // 메모리 모드에서도 이전 암호문을 제거해 연결 해제 후 되살아나지 않게 한다.
        await rm(join(directory, id), { force: true });
      });
    },
    clearMemory() { return serial(async () => { memory.clear(); }); },
  };
}

export async function createCompanionSecretStore(): Promise<SecretStore> {
  const { app, safeStorage } = await import('electron');
  await app.whenReady();
  return createSecretStore(join(app.getPath('userData'), 'secrets-v1'), safeStorage, process.platform);
}
