import { createHash } from 'node:crypto';
import { access } from 'node:fs/promises';
import { join, normalize } from 'node:path';
import { build, Platform, Arch } from 'electron-builder';
import { listPackage, extractFile } from '@electron/asar';
import { createTransformer } from 'app-builder-lib/out/fileTransformer.js';
import { inventory, json } from './util.mjs';

// Electron 어댑터다. 프로젝트 값은 모두 설정의 electron 절에서 받는다.
const platforms = { win32: Platform.WINDOWS, linux: Platform.LINUX, darwin: Platform.MAC };

const targets = (names, arch) => names.map(target => ({ target, arch: [arch] }));
const platformConfig = ({ targets: names, ...rest }, arch) => ({ ...rest, target: targets(names, arch) });

export function builderConfig(config, { app, stage, output, runtime, version, arch, feed }) {
  const e = config.electron;
  const { win, linux, mac } = e.platforms;
  return {
    appId: app.appId, productName: app.productName, executableName: app.executableName,
    directories: { app: stage, output }, electronVersion: e.version,
    extraMetadata: { version }, asar: true, npmRebuild: true, nodeGypRebuild: false,
    // 잠긴 production 트리는 프로젝트가 준비했다. builder가 다시 평탄화하지 않는다.
    beforeBuild: async () => false,
    files: [...e.files, { from: join(stage, e.modules), to: e.modules, filter: ['**/*'] }],
    extraResources: runtime ? [{ from: runtime, to: e.runtimeResource }] : [],
    publish: feed ? [{ provider: 'generic', url: feed, channel: 'latest' }] : null,
    artifactName: e.artifactName,
    win: { ...platformConfig(win, arch), signAndEditExecutable: !app.testId },
    nsis: e.nsis,
    linux: platformConfig(linux, arch),
    mac: platformConfig(mac, arch),
  };
}

export async function inspectAsar({ resources, stage }) {
  const asar = join(resources, 'app.asar');
  const names = listPackage(asar).map(path => path.replace(/^[/\\]/, '').replaceAll('\\', '/'));
  const expected = await inventory(stage);
  const transform = createTransformer(stage, {}, { version: (await json(join(stage, 'package.json'))).version });
  const contents = new Map(expected.map(file => [file.path, file]));
  for (const path of names) {
    if (contents.has(path)) {
      const hash = createHash('sha256').update(extractFile(asar, normalize(path))).digest('hex');
      const changed = await transform(join(stage, path));
      const expectedHash = changed === null || changed === undefined ? contents.get(path).sha256
        : createHash('sha256').update(changed).digest('hex');
      if (hash !== expectedHash) throw new Error(`ASAR 파일 변경: ${path}`);
      contents.delete(path);
    } else if (names.some(name => name.startsWith(`${path}/`))) continue;
    else throw new Error(`허용하지 않은 ASAR 파일: ${path}`);
  }
  const omitted = [...contents.keys()].filter(path => /\.d\.ts$|\/(?:readme|changelog)\.md$/i.test(path));
  for (const path of omitted) contents.delete(path);
  if (contents.size) throw new Error(`ASAR 파일 누락: ${[...contents.keys()].join(', ')}`);
  return { appFiles: expected.length - omitted.length, omittedDocumentation: omitted.length };
}

// Electron 자체의 LICENSE와 Chromium 고지는 macOS 외 배포물에 남아야 한다.
export async function checkNotices(resources) {
  if (process.platform === 'darwin') return;
  await access(join(resources, '../LICENSE.electron.txt'));
  await access(join(resources, '../LICENSES.chromium.html'));
}

export const adapter = {
  platforms: { win: 'win32', linux: 'linux', mac: 'darwin' },
  isArtifact: name => /\.(?:exe|AppImage|dmg|zip|blockmap)$/.test(name) || /^latest(?:-mac|-linux)?\.yml$/.test(name),
  unpackedResources(os, arch, productName) {
    return os === 'win32' ? 'win-unpacked/resources' : os === 'linux' ? 'linux-unpacked/resources'
      : `${arch === 'arm64' ? 'mac-arm64' : 'mac'}/${productName}.app/Contents/Resources`;
  },
  async build(config, { os, root, ...settings }) {
    await build({ targets: platforms[os].createTarget(undefined, Arch[settings.arch]), config: builderConfig(config, settings),
      publish: 'never', projectDir: root });
  },
};
