import assert from 'node:assert/strict';
import { app } from 'electron';
import { fileURLToPath } from 'node:url';
import { createFixture, code } from './support.mjs';
import { openWikirimWindow } from '../../apps/wikirim/src/bootstrap.ts';

app.on('window-all-closed', () => {});
void app.whenReady().then(async () => {
  assert.equal(process.env.COMPANION_LOCAL_WIKIRIM, '1');
  const fixture = await createFixture();
  await fixture.application.close();
  app.setPath('userData', fixture.directory);
  const opened = []; const requests = []; const failures = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.protocol, 'http:');
    assert.ok(['localhost', '127.0.0.1'].includes(url.hostname), '로컬 시험은 외부 서버를 호출하지 않는다.');
    const rpc = url.pathname === '/api/mcp' && options?.body ? JSON.parse(options.body) : null;
    const request = { method: options?.method ?? 'GET', path: url.pathname, tool: rpc?.params?.name ?? null };
    requests.push(request);
    const response = await originalFetch(input, { ...options, redirect: 'error' });
    request.status = response.status;
    return response;
  };
  const application = new code.WikirimApplication({ ...fixture.options, open: async (value) => {
    const url = new URL(value);
    assert.equal(url.protocol, 'http:');
    assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
    opened.push(value);
  } });
  const reportFailure = application.reportFailure.bind(application);
  application.reportFailure = async (error) => {
    failures.push(String(error?.message ?? error).replace(/(?:wkm|wks)_[\w-]+/g, '[비밀]'));
    await reportFailure(error);
  };
  await application.initialize();
  globalThis.localWikirim = { ...fixture, application, opened, requests, failures, close: async () => {
    if ((await application.getState()).wikiStatus === 'connected') await application.disconnectWiki();
    await application.close();
    await fixture.sync.close(); await fixture.retrieval.close(); await fixture.memory.close(); await fixture.server.close();
  } };
  globalThis.localWikirimWindow = await openWikirimWindow(
    fileURLToPath(new URL('../../apps/wikirim/dist/renderer/index.html', import.meta.url)), application,
    fileURLToPath(new URL('../../apps/wikirim/dist/preload.cjs', import.meta.url)), false);
  globalThis.localWikirimWindow.webContents.setBackgroundThrottling(false);
  globalThis.localWikirimWindow.setOpacity(0);
  globalThis.localWikirimWindow.setSkipTaskbar(true);
  globalThis.localWikirimWindow.showInactive();
}).catch((error) => { console.error(error); app.exit(1); });
