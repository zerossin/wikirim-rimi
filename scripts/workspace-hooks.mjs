// 공유 node_modules 의 워크스페이스 링크는 설치한 폴더를 가리킨다. 다른 작업 폴더에서 시험해도
// 그 폴더의 패키지를 쓰도록, 워크스페이스 이름은 패키지 자기 참조로 이 저장소에서 풀어 낸다(exports 제한은 그대로).
import { register } from 'node:module';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const root = new URL('../', import.meta.url);
const packages = new Map();
for (const group of ['packages', 'apps']) {
  const dir = new URL(`${group}/`, root);
  if (!existsSync(dir)) continue;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const manifest = new URL(`${group}/${entry.name}/package.json`, root);
    if (entry.isDirectory() && existsSync(manifest)) packages.set(JSON.parse(readFileSync(manifest, 'utf8')).name, manifest.href);
  }
}

export async function resolve(specifier, context, nextResolve) {
  const name = specifier.startsWith('@') ? specifier.split('/', 2).join('/') : specifier.split('/', 1)[0];
  const self = packages.get(name);
  return nextResolve(specifier, self ? { ...context, parentURL: self } : context);
}

if (!import.meta.url.includes('?hooks')) register(`${import.meta.url}?hooks`, pathToFileURL('./'));
