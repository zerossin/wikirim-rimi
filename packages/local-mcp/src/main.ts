import { runLocalMcpClient } from '@companion/core';

const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== '--connection') {
  console.error('사용법: companion-mcp --connection <local-mcp.json의 절대 경로>'); process.exitCode = 1;
} else {
  await runLocalMcpClient(args[1]!).catch(() => { console.error('Companion을 실행하고 자료와 대화를 선택한 뒤 MCP를 다시 연결하세요.'); process.exitCode = 1; });
}
