import { mkdir, writeFile, copyFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { rimiStyles } from '../packages/core/dist/react/rimi.js';
import {build} from 'esbuild';
const dir = 'out/rimi-ui';
await mkdir(dir, { recursive: true });
await build({entryPoints:['packages/core/dist/react/mascot.js'],bundle:true,minify:true,format:'esm',outfile:dir+'/mascot.js'})
await copyFile('node_modules/three/LICENSE',dir+'/THREE-LICENSE')
for (const ext of ['js', 'd.ts'])
  await copyFile('packages/core/dist/react/rimi.' + ext, dir + '/index.' + ext);
await writeFile(dir + '/style.css', rimiStyles);
await writeFile(
  dir + '/package.json',
  JSON.stringify({
    name: '@wikirim/rimi-ui',
    version: '0.1.2',
    type: 'module',
    private: true,
    main: './index.js',
    types: './index.d.ts',
    files: ['mascot.js','THREE-LICENSE','index.js', 'index.d.ts', 'style.css'],
    peerDependencies: { react: '>=19','lucide-react':'^0.468.0','react-markdown':'^9.1.0','remark-gfm':'^4.0.1' },
  }),
);
execFileSync('npm', ['pack', './' + dir, '--pack-destination', 'out'], {
  stdio: 'inherit',
});
