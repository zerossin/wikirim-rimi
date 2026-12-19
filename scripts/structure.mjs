import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDependencies } from './ensure-dependencies.mjs';

const toolRoot = fileURLToPath(new URL('../', import.meta.url));

export function compareBaseline(counts, baseline) {
  return Object.entries(counts).filter(([rule, count]) =>
    !Number.isInteger(baseline[rule]) || baseline[rule] < 0 || count > baseline[rule]
  ).map(([rule, count]) => `${rule}: ${count} > ${baseline[rule] ?? '기준선 없음'}`);
}

function commandJson(binary, args, deadline) {
  const result = spawnSync(process.execPath, [resolve(toolRoot, binary), ...args], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    timeout: Math.max(1, deadline - Date.now()),
  });
  if (result.error || ![0, 1].includes(result.status)) throw new Error(result.error?.message || result.stderr || result.stdout);
  if (!result.stdout.trim()) throw new Error(result.stderr || '분석 도구가 JSON을 반환하지 않았습니다.');
  return JSON.parse(result.stdout);
}

export function measureStructure(deadline = Date.now() + 60_000) {
  const baseline = JSON.parse(readFileSync('scripts/structure-baseline.json', 'utf8'));
  const counts = {
    'dependency-cruiser/no-cycles': 0, 'dependency-cruiser/core-no-apps': 0,
    'dependency-cruiser/apps-public-core-only': 0, 'dependency-cruiser/apps-no-core-internals': 0,
    'dependency-cruiser/no-unresolved': 0, 'knip/files': 0, 'knip/exports': 0,
    'knip/types': 0, 'sonarjs/cognitive-complexity': 0,
  };
  const details = [];
  const add = (rule, detail) => { counts[rule] = (counts[rule] ?? 0) + 1; details.push(`${rule}: ${detail}`); };
  const graph = commandJson('node_modules/dependency-cruiser/bin/dependency-cruiser.mjs',
    ['packages', 'apps', 'scripts', '--config', 'dependency-cruiser.config.cjs', '--output-type', 'json'], deadline);
  for (const violation of graph.summary.violations) add(`dependency-cruiser/${violation.rule.name}`, `${violation.from} -> ${violation.to}`);
  const knip = commandJson('node_modules/knip/bin/knip.js',
    ['--config', 'knip.json', '--reporter', 'json', '--include', 'files,exports,types', '--no-progress'], deadline);
  if (!Array.isArray(knip.issues)) throw new Error('knip 결과에 issues가 없습니다.');
  for (const issue of knip.issues) {
    for (const kind of ['files', 'exports', 'types']) {
      for (const item of issue[kind] ?? []) add(`knip/${kind}`, `${issue.file ?? ''} ${item.name}`);
    }
  }
  const lint = commandJson('node_modules/eslint/bin/eslint.js',
    ['.', '--format', 'json'], deadline);
  for (const file of lint) {
    for (const message of file.messages) {
      if (message.fatal) throw new Error(`${file.filePath}:${message.line} ${message.message}`);
      add(message.ruleId, `${file.filePath}:${message.line} ${message.message}`);
    }
  }
  return { counts, baseline, details };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const started = Date.now();
  try {
    await ensureDependencies(toolRoot, started + 60_000);
    const { counts, baseline, details } = measureStructure(started + 60_000);
    const failures = compareBaseline(counts, baseline);
    console.log(JSON.stringify(counts, null, 2));
    if (failures.length) {
      console.error([...details, ...failures].join('\n'));
      process.exitCode = 1;
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
  console.log(`구조 검사 시간: ${((Date.now() - started) / 1000).toFixed(2)}초 / 60초`);
}
