import { app } from 'electron';
import { fileURLToPath } from 'node:url';
import { createFixture } from './support.mjs';
import { openWikirimWindow } from '../../apps/wikirim/src/bootstrap.ts';

app.on('window-all-closed', () => {});
void app.whenReady().then(async () => {
  const fixture = await createFixture({ signedIn: false });
  app.setPath('userData', fixture.directory);
  globalThis.w2 = fixture;
  globalThis.w2Window = await openWikirimWindow(
    fileURLToPath(new URL('../../apps/wikirim/dist/renderer/index.html', import.meta.url)), fixture.application,
    fileURLToPath(new URL('../../apps/wikirim/dist/preload.cjs', import.meta.url)), false);
  globalThis.w2Window.webContents.setBackgroundThrottling(false);
  // 한 번도 표시하지 않은 창은 프레임을 그리지 않아 Playwright의 안정성 대기가 2초씩 늘어난다. 투명·비활성으로 표시해 화면을 가리지 않는다.
  globalThis.w2Window.setOpacity(0); globalThis.w2Window.setSkipTaskbar(true); globalThis.w2Window.showInactive();
}).catch((error) => { console.error(error); app.exit(1); });
