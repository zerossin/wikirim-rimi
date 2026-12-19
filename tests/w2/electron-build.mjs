import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// 공유 설치 링크 대신 현재 작업 가지의 공개 빌드를 Electron main에 결속한다.
export async function buildElectronEntry(output, entry) {
  await mkdir(output, { recursive: true });
  await build({ entryPoints: [fileURLToPath(entry)], outfile: join(output, 'main.mjs'), bundle: true, format: 'esm', platform: 'node', packages: 'external',
    define: { 'import.meta.url': JSON.stringify(entry.href) }, plugins: [{ name: '현재-작업-가지-코어', setup(builder) {
      builder.onResolve({ filter: /^@companion\/core(?:\/electron)?$/ }, ({ path }) => ({
        path: new URL(path.endsWith('/electron') ? '../../packages/core/dist/electron/index.js' : '../../packages/core/dist/index.js', import.meta.url).href, external: true,
      }));
    } }] });
}
