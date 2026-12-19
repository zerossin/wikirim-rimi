import { launchLocalMcp } from './main.js';

// Electron의 내장 Node 모드: Chromium·창·전역 인증 초기화 없이 설치 실행 파일을 재사용한다.
const index = process.argv.indexOf('--mcp');
if (index < 0) { console.error('앱 설정에서 복사한 MCP 등록 명령을 사용하세요.'); process.exitCode = 1; }
else void launchLocalMcp(() => { throw new Error('--data-dir로 앱 자료 폴더를 지정하세요.'); }, process.argv.slice(index + 1))
  .catch((error) => { console.error(error instanceof Error ? error.message : '로컬 MCP를 시작하지 못했습니다.'); process.exitCode = 1; });
