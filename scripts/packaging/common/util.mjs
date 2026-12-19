import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

// 공용부의 바탕 도구다. 프로젝트 이름·경로를 알지 못한다.
export const run = promisify(execFile);
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const json = async path => JSON.parse(await readFile(path, 'utf8'));

export function inside(root, name) {
  const path = resolve(root, name);
  const child = relative(resolve(root), path);
  if (!child || child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) {
    throw new Error(`폴더 밖 경로: ${name}`);
  }
  return path;
}

export async function digestFile(path, algorithm = 'sha256', encoding = 'hex') {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest(encoding);
}

export async function inventory(root, prefix = '') {
  const files = [];
  for (const entry of await readdir(resolve(root, prefix), { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    const path = inside(root, name);
    if (entry.isDirectory()) files.push(...await inventory(root, name));
    else if (entry.isFile()) {
      const info = await lstat(path);
      files.push({ path: name, size: info.size, sha256: await digestFile(path) });
    } else throw new Error(`일반 파일이 아닌 항목: ${name}`);
  }
  return files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
}

export function options(argv, allowed) {
  const result = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, '');
    if (!argv[i].startsWith('--') || !Object.hasOwn(allowed, key) || Object.hasOwn(result, key)) {
      throw new Error(`잘못된 인자: ${argv[i]}`);
    }
    if (allowed[key] === 'flag') result[key] = true;
    else {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`인자 값이 필요함: --${key}`);
      result[key] = value;
    }
  }
  return result;
}

export const isMain = url => process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === url;
export function cliError(error) { console.error(error.message); process.exitCode = 1; }
