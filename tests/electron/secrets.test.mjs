import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createSecretStore } from '../../packages/core/dist/electron/secrets.js';

const key = { scope: { serverId: 'server', accountId: 'account', rootId: 'root', viewId: 'view' }, name: 'mcp-token' };
function cryptoFixture() {
  const key = randomBytes(32);
  return {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    decryptStringAsync: async (value) => {
      const cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      cipher.setAuthTag(value.subarray(12, 28));
      return { result: Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]).toString('utf8'), shouldReEncrypt: false };
    },
  };
}
async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'companion-secret-test-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('암호문만 저장하고 재시작·범위 분리·동시 갱신·삭제를 보장한다', async (t) => {
  const path = await directory(t);
  const safe = cryptoFixture();
  const store = await createSecretStore(path, safe, 'win32');
  assert.equal(store.persistence, 'encrypted');
  await Promise.all([store.set(key, '합성 비밀 하나'), store.set(key, '합성 비밀 둘')]);
  assert.equal(await store.get(key), '합성 비밀 둘');
  const files = await readdir(path);
  assert.equal(files.length, 1);
  assert.match(files[0], /^[a-f0-9]{64}$/);
  assert.equal((await readFile(join(path, files[0]))).includes(Buffer.from('합성 비밀')), false);
  const restarted = await createSecretStore(path, safe, 'win32');
  assert.equal(await restarted.get(key), '합성 비밀 둘');
  for (const field of Object.keys(key.scope)) {
    assert.equal(await store.get({ ...key, scope: { ...key.scope, [field]: 'other' } }), undefined);
  }
  assert.equal(await store.get({ ...key, name: 'sync-key' }), undefined);
  await store.delete(key);
  assert.equal(await restarted.get(key), undefined);
  assert.deepEqual(await readdir(path), []);
});

test('불명·비가용·Linux 저장소는 암호화 함수와 디스크 쓰기 없이 메모리만 쓴다', async (t) => {
  const root = await directory(t);
  for (const platform of ['linux', 'freebsd', 'win32']) {
    const path = join(root, platform);
    const safe = { isAsyncEncryptionAvailable: async () => platform !== 'win32',
      encryptStringAsync: async () => { throw new Error('호출 금지'); }, decryptStringAsync: async () => { throw new Error('호출 금지'); } };
    const store = await createSecretStore(path, safe, platform);
    assert.equal(store.persistence, 'memory');
    await store.set(key, '합성 메모리 비밀');
    assert.equal(await store.get(key), '합성 메모리 비밀');
    assert.equal(await (await createSecretStore(path, safe, platform)).get(key), undefined);
    await store.clearMemory();
    assert.equal(await store.get(key), undefined);
    await assert.rejects(readdir(path), { code: 'ENOENT' });
    await store.delete(key);
  }
});

test('손상·일시 장애에서 평문 전환 없이 실패하고 키 회전 시 암호문을 갱신한다', async (t) => {
  const path = await directory(t);
  const safe = cryptoFixture();
  const store = await createSecretStore(path, safe, 'darwin');
  await store.set(key, '합성 회전 비밀');
  const file = join(path, (await readdir(path))[0]);
  const before = await readFile(file);
  const decrypt = safe.decryptStringAsync;
  safe.decryptStringAsync = async (value) => ({ ...await decrypt(value), shouldReEncrypt: true });
  assert.equal(await store.get(key), '합성 회전 비밀');
  assert.notDeepEqual(await readFile(file), before);
  safe.isAsyncEncryptionAvailable = async () => false;
  await assert.rejects(store.set(key, '저장되면 안 됨'), /안전하게 저장/);
  safe.isAsyncEncryptionAvailable = async () => true;
  assert.equal(await store.get(key), '합성 회전 비밀');
  await writeFile(file, '손상된 합성 자료');
  await assert.rejects(store.get(key), /다시 연결/);
  assert.deepEqual(await readdir(path), [file.split(/[\\/]/).at(-1)]);
});
