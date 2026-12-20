import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { build } from 'esbuild';
import { UpdateController } from '../../packages/core/dist/update/index.js';

const bundle = await build({ entryPoints: ['apps/wikirim/src/features/ipc.ts'],
  platform: 'node', bundle: true, format: 'esm', external: ['electron'], write: false });
const { bindWikirimIpc } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));

async function fixture() {
  const engine = new EventEmitter();
  engine.checkForUpdates = async () => engine.emit('update-available', { version: '1.0.1' });
  engine.downloadUpdate = async () => engine.emit('update-downloaded', { version: '1.0.1' });
  let installs = 0;
  engine.quitAndInstall = () => installs++;
  const updates = new UpdateController(engine, true, async () => {});
  await updates.check();
  await updates.download();
  const { promise, resolve } = Promise.withResolvers();
  const frame = { url: 'file:///index.html' };
  const webContents = { mainFrame: frame };
  let invoke;
  bindWikirimIpc({handle: (_, cb) => {invoke = cb;}}, {webContents, once(){}, isDestroyed:()=>false}, frame.url, {
    onState:()=>()=>{}, sharedChat:()=>promise, relay:()=>promise, personalSettings:()=>promise,
    withActivity: async work => {
      const end = updates.beginActivity();
      try {return await work();} finally {end();}
    },
  });
  return { call:(name, ...args)=>invoke({sender:webContents,senderFrame:frame},name,args),
    updates, resolve, installs:()=>installs };
}
test('focus refresh after the native restart dialog and an idle web listener cannot block installation', async () => {
  const f = await fixture();
  const pending = [f.call('sharedChat', {}, {action:'read'}), f.call('sharedChat', {}, {action:'open'}),
    f.call('relay', {}, 'session','model','test'), f.call('personalSettings', {}, 'status','')];
  assert.equal(await f.updates.restart(), 'requested');
  assert.equal(f.installs(), 1);
  f.resolve();
  await Promise.all(pending);
});
test('real submissions and writes still prevent restart until completion', async () => {
  for (const action of ['send','delete','remember','forget']) {
    const f = await fixture();
    const request = f.call('sharedChat', {}, {action});
    assert.equal(await f.updates.restart(), 'blocked');
    f.resolve(); await request;
    assert.equal(await f.updates.restart(), 'requested');
  }
});
