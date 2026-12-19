import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import electronPath from 'electron';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { createFixture } from '../w2/support.mjs';
import { isolatedEnv } from '../../scripts/codex/common.mjs';

export async function standaloneFixture() {
  const fixture = await createFixture({ databaseName: 'companion.sqlite', preferencesName: 'wikirim-v1.json' });
  await fixture.connect();
  return fixture;
}

export async function standaloneCommand() {
  if (process.env.COMPANION_MCP_EXECUTABLE) return { command: process.env.COMPANION_MCP_EXECUTABLE,
    args: JSON.parse(process.env.COMPANION_MCP_ARGS ?? '[]') };
  const output = resolve('out/mcp-process'); await mkdir(output, { recursive: true });
  await build({ entryPoints: [fileURLToPath(new URL('../../apps/wikirim/src/mcp/node.ts', import.meta.url))], outfile: resolve(output, 'mcp.mjs'), bundle: true, platform: 'node', format: 'esm',
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
    plugins: [{ name: '현재-공개-코어', setup(builder) { builder.onResolve({ filter: /^@companion\/core$/ }, () => ({ path: resolve('packages/core/dist/index.js') })); } }] });
  return { command: electronPath, args: [resolve(output, 'mcp.mjs')] };
}

export async function connectStandalone(t, data, flags = []) {
  const command = await standaloneCommand();
  const client = new Client({ name: 'companion-synthetic', version: '0.0.0' });
  const protocolErrors = []; client.onerror = (error) => protocolErrors.push(error.message);
  const transport = new StdioClientTransport({ ...command, args: [...command.args, '--mcp', '--data-dir', data, ...flags], env: { ...isolatedEnv(data), ELECTRON_RUN_AS_NODE: '1' }, stderr: 'pipe' });
  let stderr = ''; transport.stderr.on('data', (bytes) => { stderr += bytes; });
  t.after(() => client.close());
  try { await client.connect(transport, { timeout: 15_000 }); }
  catch (error) { await client.close(); throw new Error(`${error.message}\n${stderr}`); }
  return { client, stderr: () => stderr, command, transport, protocolErrors };
}

export async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
}
