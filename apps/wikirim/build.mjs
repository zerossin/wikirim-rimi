import { build } from 'esbuild';
import { cp, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { companionCsp } from '@companion/core/electron';
import { companionStyles,rimiStyles } from '@companion/core/react';

const directory = fileURLToPath(new URL('./', import.meta.url));
const output = fileURLToPath(new URL('./dist/', import.meta.url));
await mkdir(`${output}/renderer`, { recursive: true });
await cp(directory+'/src/renderer/fonts',output+'/renderer/fonts',{recursive:true});
await copyFile(directory + '/src/renderer/rimi.png', output + '/renderer/rimi.png');
await build({ entryPoints: { main: `${directory}/src/main.ts`, bootstrap: `${directory}/src/bootstrap.ts`, mcp: `${directory}/src/mcp/main.ts` }, outdir: output, bundle: true, platform: 'node', format: 'esm',
  packages: 'external', external: ['@companion/core', '@companion/core/electron'] });
await build({ entryPoints: [`${directory}/src/mcp/node.ts`], outfile: `${output}/mcp.mjs`, bundle: true, platform: 'node', format: 'esm',
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
  plugins: [{ name: '현재-공개-코어', setup(builder) {
    builder.onResolve({ filter: /^@companion\/core$/ }, () => ({ path: fileURLToPath(new URL('../../packages/core/dist/index.js', import.meta.url)) }));
  } }] });
await build({ entryPoints: [`${directory}/src/preload.ts`], outfile: `${output}/preload.cjs`, bundle: true, platform: 'node', format: 'cjs', external: ['electron'] });
await build({ entryPoints: [`${directory}/src/renderer/main.tsx`], outfile: `${output}/renderer/main.js`, bundle: true, platform: 'browser', format: 'iife', minify: true, legalComments:'inline', define: { 'process.env.NODE_ENV': '"production"', 'process.env.RIMI_PREVIEW_ORIGIN': JSON.stringify(process.env.RIMI_PREVIEW_ORIGIN || '') } });
await writeFile(`${output}/renderer/main.css`, companionStyles + await readFile(`${directory}/src/renderer/styles.css`, 'utf8') + rimiStyles);
await writeFile(`${output}/renderer/index.html`, `<!doctype html><html lang="ko"><head><meta http-equiv="Content-Security-Policy" content="${companionCsp}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>리미 데스크톱</title><link rel="stylesheet" href="./fonts/pretendard-dynamic.css"><link rel="stylesheet" href="./main.css"></head><body><div id="root"></div><script src="./main.js"></script></body></html>`);
console.log('위키림 앱 빌드 완료');
