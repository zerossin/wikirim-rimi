import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

await build({ entryPoints: [fileURLToPath(new URL('./src/main.ts', import.meta.url))],
  outfile: fileURLToPath(new URL('./dist/cli.mjs', import.meta.url)), bundle: true, platform: 'node', format: 'esm',
  banner: { js: '#!/usr/bin/env node\nimport { createRequire } from "node:module"; const require = createRequire(import.meta.url);' } });
console.log('로컬 MCP 패키지 빌드 완료');
