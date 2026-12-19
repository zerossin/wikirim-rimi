import { app, clipboard } from 'electron';
import { fileURLToPath } from 'node:url';
import { createFixture } from './support.mjs';
import { openWikirimWindow } from '../../apps/wikirim/src/bootstrap.ts';
import { mcpCommands } from '../../apps/wikirim/src/mcp/commands.ts';

void app.whenReady().then(async () => {
  const fixture = await createFixture({ signedIn: false });
  const commands = mcpCommands(process.execPath, fixture.directory, process.platform);
  // OS 클립보드는 잠긴 데스크톱·다른 프로세스가 점유하면 쓰기가 조용히 실패하므로 앱이 넘긴 명령을 따로 기록해 확인한다.
  const copied = [];
  fixture.options.mcp = { commands, copy: (command) => { copied.push(command); clipboard.writeText(command); } };
  app.setPath('userData', fixture.directory);
  globalThis.mcpSettings = { fixture, commands, copied };
  const window = await openWikirimWindow(fileURLToPath(new URL('../../apps/wikirim/dist/renderer/index.html', import.meta.url)), fixture.application,
    fileURLToPath(new URL('../../apps/wikirim/dist/preload.cjs', import.meta.url)), false);
  window.webContents.setBackgroundThrottling(false);
  window.setOpacity(0); window.setSkipTaskbar(true); window.showInactive();
  globalThis.mcpSettings.window = window;
}).catch((error) => { console.error(error); app.exit(1); });
