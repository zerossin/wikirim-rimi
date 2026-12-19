import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { openSqliteMemoryStore, openSqliteRetrievalService, openSqliteSyncEngine } from '@companion/core';
import { createFixture, code } from '../w2/support.mjs';

export async function fixture(t, options) {
  const initial = await createFixture(options);
  let reopened;
  t.after(async () => {
    if (reopened) await closeStores(reopened);
    await initial.close();
  });
  return { ...initial, restart: async () => {
    assert.equal(reopened, undefined, '시험당 디스크 재시작은 한 번만 한다.');
    await closeStores(initial);
    const path = join(initial.directory, 'test.sqlite');
    const memory = await openSqliteMemoryStore(path);
    const retrieval = await openSqliteRetrievalService(path);
    const sync = await openSqliteSyncEngine(path, undefined, ['normal', 'play']);
    const preferences = new code.Preferences(join(initial.directory, 'preferences.json'));
    const application = new code.WikirimApplication({ ...initial.options, memory, retrieval, sync, preferences });
    reopened = { application, memory, retrieval, sync, preferences };
    await application.initialize();
    return reopened;
  } };
}

async function closeStores(value) {
  await value.application.close();
  await value.sync.close(); await value.retrieval.close(); await value.memory.close();
}

export function stateWhen(application, predicate) {
  return new Promise((done) => {
    const off = application.onState((state) => { if (predicate(state)) { off(); done(state); } });
  });
}

// 비밀·본문·모델 답변을 보고서에 복사하지 않는다. 화면은 합성 전용 시험만 수집한다.
export async function evidence(name, details) {
  if (!process.env.COMPANION_EVIDENCE_DIR) return;
  const directory = resolve(process.env.COMPANION_EVIDENCE_DIR);
  await mkdir(directory, { recursive: true });
  const git = (args) => execFileSync('git', ['-C', process.cwd(), ...args], { encoding: 'utf8' }).trim();
  const report = { formatVersion: 1, recordedAt: new Date().toISOString(), platform: process.platform, arch: process.arch,
    commit: git(['rev-parse', 'HEAD']), dirty: Boolean(git(['status', '--porcelain'])),
    lockSha256: createHash('sha256').update(await readFile('package-lock.json')).digest('hex'), ...details };
  await writeFile(join(directory, `${name}.json`), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
}
