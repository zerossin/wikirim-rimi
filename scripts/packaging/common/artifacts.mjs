import { readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { digestFile, run, sha256 } from './util.mjs';

export async function sourceIdentity(root) {
  const git = args => run('git', ['-C', root, ...args]);
  if ((await git(['status', '--porcelain'])).stdout.trim()) throw new Error('커밋된 깨끗한 소스에서 패키징해 주세요.');
  return { source: (await git(['rev-parse', 'HEAD'])).stdout.trim(),
    sourceFingerprint: sha256((await git(['ls-tree', '-r', '--full-tree', 'HEAD'])).stdout) };
}

export async function artifactManifest(output, accept) {
  const artifacts = [];
  for (const name of await readdir(output)) {
    if (!accept(name)) continue;
    const path = join(output, name);
    artifacts.push({ name, size: (await stat(path)).size, sha256: await digestFile(path) });
  }
  return artifacts;
}

export async function verifyArtifacts(base, manifest) {
  if (manifest.dirty || !/^[a-f0-9]{40}$/.test(manifest.source) || !/^[a-f0-9]{64}$/.test(manifest.sourceFingerprint)) throw new Error('깨끗한 커밋의 빌드 명세가 필요합니다.');
  for (const file of manifest.artifacts) {
    if (basename(file.name) !== file.name) throw new Error('산출물 경로가 잘못됐습니다.');
    const path = join(base, 'artifacts', file.name);
    if ((await stat(path)).size !== file.size || await digestFile(path) !== file.sha256) throw new Error('산출물 크기·해시가 빌드 명세와 다릅니다.');
  }
}
