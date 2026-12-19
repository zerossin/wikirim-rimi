import { app, dialog } from 'electron';
import { launchWikirim } from './bootstrap.js';
import { launchLocalMcp } from './mcp/main.js';

const mcp = process.argv.indexOf('--mcp');
const starting = mcp < 0 ? launchWikirim() : launchLocalMcp(() => app.getPath('userData'), process.argv.slice(mcp + 1), () => app.quit());
void starting.catch((error) => {
  if (mcp >= 0) { console.error(error instanceof Error ? error.message : '로컬 MCP를 시작하지 못했습니다.'); app.exit(1); return; }
  dialog.showErrorBox('위키림 앱을 열 수 없습니다', '설치 파일과 로컬 자료 폴더를 확인한 뒤 다시 실행하세요.');
  app.quit();
});
