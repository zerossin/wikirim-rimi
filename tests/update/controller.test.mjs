import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { UpdateController, createUpdateController } from '../../packages/core/dist/update/index.js';

class Engine extends EventEmitter {
  installs = 0;
  checks = 0;
  async checkForUpdates() { this.checks++; this.emit('update-available', { version: '0.1.1' }); }
  async downloadUpdate() { this.emit('update-downloaded', { version: '0.1.1' }); }
  quitAndInstall(silent, relaunch) { assert.equal(silent, true); assert.equal(relaunch, true); this.installs++; }
}

test('미설정 feed는 네트워크 호출과 설치를 하지 않는다', async () => {
  assert.equal(createUpdateController({ enabled: false, prepareRestart: async () => {} }).state.phase, 'disabled');
  const engine = new Engine();
  const updates = new UpdateController(engine, false, async () => {});
  await updates.check(); await updates.download();
  engine.emit('update-available', { version: '0.1.1' });
  assert.equal(await updates.restart(), 'blocked');
  assert.equal(engine.checks, 0); assert.equal(engine.installs, 0);
  assert.equal(engine.autoDownload, false); assert.equal(engine.autoInstallOnAppQuit, false); assert.equal(engine.allowDowngrade, false);
});

test('작업 중 재시작 금지, 저장 완료까지 새 작업 금지, 명시적 설치는 한 번', async () => {
  const engine = new Engine();
  let finish;
  const updates = new UpdateController(engine, true, () => new Promise(resolve => { finish = resolve; }));
  const states = [];
  const unsubscribe = updates.subscribe(state => states.push(state.phase));
  const end = updates.beginActivity();
  await updates.check(); await updates.download();
  assert.equal(updates.state.phase, 'ready');
  assert.equal(await updates.restart(), 'blocked');
  end(); end();
  const restart = updates.restart();
  assert.throws(() => updates.beginActivity(), /준비/);
  assert.equal(await updates.restart(), 'blocked'); assert.equal(engine.installs, 0);
  finish(); assert.equal(await restart, 'requested');
  assert.throws(() => updates.beginActivity(), /준비/);
  assert.equal(engine.installs, 1); assert.equal(await updates.restart(), 'blocked');
  assert.deepEqual(states, ['checking', 'available', 'downloading', 'ready', 'installing']);
  unsubscribe();
});

test('네트워크·해시 실패와 flush 실패는 안전한 오류이며 설치하지 않는다', async () => {
  const engine = new Engine();
  engine.checkForUpdates = async () => { throw new Error('token=PRIVATE'); };
  const updates = new UpdateController(engine, true, async () => { throw new Error('PRIVATE/path'); });
  await updates.check();
  assert.equal(updates.state.phase, 'error'); assert.doesNotMatch(updates.state.message, /PRIVATE/);
  engine.emit('update-available', { version: '0.1.1' });
  engine.downloadUpdate = async () => { throw new Error('sha512 mismatch PRIVATE'); };
  await updates.download(); assert.equal(updates.state.phase, 'error');
  engine.emit('update-downloaded', { version: '0.1.1' });
  assert.equal(await updates.restart(), 'failed'); assert.equal(engine.installs, 0);
  assert.doesNotMatch(JSON.stringify(updates.state), /PRIVATE/);
});

test('설치기가 동기로 error를 보내면 복구를 기다리고 실패를 반환한다', async () => {
  const engine = new Engine();
  engine.quitAndInstall = () => { engine.emit('error', new Error('PRIVATE installer')); };
  let finish;
  const updates = new UpdateController(engine, true, async () => {}, () => new Promise(resolve => { finish = resolve; }));
  await updates.check(); await updates.download();
  const restart = updates.restart();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(updates.state.phase, 'recovering');
  assert.throws(() => updates.beginActivity(), /준비/);
  engine.emit('update-downloaded', { version: '0.1.1' });
  assert.equal(updates.state.phase, 'recovering');
  finish(); assert.equal(await restart, 'failed');
  assert.equal(updates.state.phase, 'error');
  assert.match(updates.state.message, /설치하지 못/);
  assert.doesNotMatch(updates.state.message, /PRIVATE/);
  updates.beginActivity()();
});

test('설치 요청 뒤의 비동기 error도 알리고 저장소 복구 전에는 새 작업을 막는다', async () => {
  const engine = new Engine();
  let finish;
  const updates = new UpdateController(engine, true, async () => {}, () => new Promise(resolve => { finish = resolve; }));
  await updates.check(); await updates.download();
  assert.equal(await updates.restart(), 'requested');
  assert.throws(() => updates.beginActivity(), /준비/);
  await new Promise(resolve => setImmediate(() => { engine.emit('error', new Error('PRIVATE')); resolve(); }));
  assert.equal(updates.state.phase, 'recovering');
  assert.throws(() => updates.beginActivity(), /준비/);
  finish(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(updates.state.phase, 'error');
  updates.beginActivity()();
});

test('설치 예외 뒤 복구도 실패하면 재실행 안내와 작업 잠금을 유지한다', async () => {
  const engine = new Engine();
  engine.quitAndInstall = () => { throw new Error('PRIVATE'); };
  const updates = new UpdateController(engine, true, async () => {}, async () => { throw new Error('PRIVATE'); });
  await updates.check(); await updates.download();
  assert.equal(await updates.restart(), 'failed');
  assert.equal(updates.state.phase, 'recovery-failed');
  assert.match(updates.state.message, /다시 실행/);
  assert.doesNotMatch(updates.state.message, /PRIVATE/);
  assert.throws(() => updates.beginActivity(), /준비/);
  const checks = engine.checks;
  await updates.check(); await updates.download();
  assert.equal(engine.checks, checks);
});

test('운영 업데이트는 서명한 버전과 파일만 설치한다', async () => {
  const { generateKeyPairSync, sign } = await import('node:crypto');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const file = { url: 'Rimi-Setup-1.2.3.exe', sha512: 'fixture', size: 321 };
  const signature = sign(null, Buffer.from(JSON.stringify(['1.2.3', file.url, file.sha512, file.size])), privateKey).toString('base64');
  const data = { version: '1.2.3', files: [file], signature };
  const engine = new Engine();
  const controller = new UpdateController(engine, true, async () => {}, undefined, publicKey.export({type:'spki',format:'pem'}));
  for (const modified of [{signature:''}, {version:'1.2.4'}, {files:[file,file]}, {files:[{...file,sha512:'other'}]}, {packages:{}}]) {
    engine.emit('update-available', {...data,...modified});
    assert.equal(controller.state.phase, 'error');
    assert.equal(await controller.restart(), 'blocked');
  }
  engine.emit('update-available', data);
  engine.downloadUpdate = async () => engine.emit('update-downloaded', {...data,downloadedFile:'file.exe'});
  await controller.download();
  assert.equal(controller.state.phase, 'ready');
  assert.equal(await controller.restart(), 'requested');
});
