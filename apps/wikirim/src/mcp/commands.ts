/** 설정 파일을 건드리지 않고 사용자가 실행할 등록 명령만 만든다. */
export function mcpCommands(executable: string, dataDirectory: string, platform: string, developmentEntry?: string) {
  const quote = (value: string) => platform === 'win32' ? `'${value.replaceAll('"', '\\"').replaceAll("'", "''")}'` : `'${value.replaceAll("'", "'\"'\"'")}'`;
  // AppImage를 다시 마운트해도 실행 중인 내장 Node의 실제 경로에서 ASAR를 찾는다.
  const path = developmentEntry ? JSON.stringify(developmentEntry)
    : `require('node:path').join(process.execPath,'..','${platform === 'darwin' ? '../Resources' : 'resources'}','app.asar','mcp.mjs')`;
  const loader = `import(require('node:url').pathToFileURL(${path}).href)`;
  const command = [executable, '--eval', loader, '--', '--mcp', '--data-dir', dataDirectory].map(quote).join(' ');
  const environment = ' --env ELECTRON_RUN_AS_NODE=1';
  return { codex: `codex mcp add companion${environment} -- ${command}`, claude: `claude mcp add --transport stdio --scope user companion${environment} -- ${command}` };
}
