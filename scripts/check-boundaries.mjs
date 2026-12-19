import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { resolve, relative, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const publicImports = new Set(['@companion/core', '@companion/core/electron', '@companion/core/react']);
const sourceExtension = /\.(?:[cm]?[jt]sx?)$/;
const ignored = new Set(['node_modules', 'dist', 'out', 'release', '.git']);
const dependencyFields = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const slash = (path) => path.replaceAll('\\', '/');

function walk(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isSymbolicLink() || ignored.has(entry.name)) return [];
    return entry.isDirectory() ? walk(path) : [path];
  });
}

/** 문자열 검색 대신 TS AST로 import, 재노출, require, import 타입을 함께 검사한다. */
function imports(file, report) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const found = [];
  const add = (node) => {
    if (ts.isStringLiteralLike(node)) found.push(node.text);
    else report('계산된 모듈 경로는 의존 경계를 검증할 수 없습니다.');
  };
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) add(node.moduleSpecifier);
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && node.moduleReference.expression) add(node.moduleReference.expression);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      if (node.arguments[0]) add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return found;
}

/** 패키지 목록, 소유자 판정, 의존 그래프, 오류 목록을 한 문맥으로 묶는다. */
function createContext(root, files) {
  const manifests = files.filter((file) => file.endsWith('package.json')).map((file) => ({
    directory: dirname(file),
    value: JSON.parse(readFileSync(file, 'utf8')),
  }));
  const graph = new Map();
  return {
    root,
    manifests,
    byName: new Map(manifests.map((item) => [item.value.name, item])),
    errors: [],
    graph,
    owner: (file) => manifests.filter((item) => {
      const path = relative(item.directory, file);
      return !path.startsWith('..') && !isAbsolute(path);
    }).sort((a, b) => b.directory.length - a.directory.length)[0],
    isCore: (item) => item?.value.name === '@companion/core',
    isApp: (item) => item && slash(relative(root, item.directory)).startsWith('apps/'),
    label: (file) => slash(relative(root, file)),
    edge(from, to) {
      if (!graph.has(from)) graph.set(from, new Set());
      graph.get(from).add(to);
    },
  };
}

function createOptionsReader() {
  const configs = new Map();
  return (file) => {
    const config = ts.findConfigFile(dirname(file), existsSync);
    if (!config) return { moduleResolution: ts.ModuleResolutionKind.NodeNext, module: ts.ModuleKind.NodeNext, allowJs: true };
    if (!configs.has(config)) {
      const read = ts.readConfigFile(config, ts.sys.readFile);
      const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(config));
      configs.set(config, { ...parsed.options, allowJs: true });
    }
    return configs.get(config);
  };
}

function checkSpecifier(context, file, specifier, compilerOptions) {
  const { byName, owner, isCore, isApp, label, edge, errors } = context;
  const from = owner(file);
  if (specifier.startsWith('@companion/core/') && !publicImports.has(specifier)) {
    errors.push(`${label(file)}: 코어 비공개 import ${specifier}`);
  }
  const dependency = [...byName.keys()].find((name) => specifier === name || specifier.startsWith(`${name}/`));
  const target = ts.resolveModuleName(specifier, file, compilerOptions, ts.sys).resolvedModule?.resolvedFileName;
  const to = target ? owner(target) : byName.get(dependency);
  if (isCore(from) && isApp(to)) errors.push(`${label(file)}: 코어가 앱을 참조합니다: ${specifier}`);
  if (isApp(from) && isCore(to) && !publicImports.has(specifier)) errors.push(`${label(file)}: 앱은 코어 공개 진입점만 사용해야 합니다: ${specifier}`);
  if (target && !slash(target).includes('/node_modules/')) edge(file, resolve(target));
  if (to && from && to !== from) edge(from.directory, to.directory);
}

function checkSources(context, files) {
  const options = createOptionsReader();
  for (const file of files.filter((item) => sourceExtension.test(item))) {
    const report = (message) => context.errors.push(`${context.label(file)}: ${message}`);
    for (const specifier of imports(file, report)) checkSpecifier(context, file, specifier, options(file));
  }
}

function checkDependency(context, directory, value, name, version) {
  const { byName, isCore, isApp, label, edge, errors, root } = context;
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) errors.push(`${label(directory)}/package.json: 의존 버전을 고정해야 합니다: ${name}`);
  const to = byName.get(name);
  if (!to || directory === root) return;
  edge(directory, to.directory);
  if (isCore({ value }) && isApp(to)) errors.push(`${label(directory)}/package.json: 코어의 앱 의존 ${name}`);
}

function checkManifests(context) {
  const { root, manifests } = context;
  const allManifests = [...manifests];
  const rootManifest = resolve(root, 'package.json');
  if (existsSync(rootManifest)) allManifests.push({ directory: root, value: JSON.parse(readFileSync(rootManifest, 'utf8')) });
  for (const { directory, value } of allManifests) {
    for (const field of dependencyFields) {
      for (const [name, version] of Object.entries(value[field] ?? {})) checkDependency(context, directory, value, name, version);
    }
  }
}

function checkCoreExports(context) {
  const core = context.byName.get('@companion/core');
  if (!core || JSON.stringify(Object.keys(core.value.exports ?? {}).sort()) !== JSON.stringify(['.', './electron', './react'].sort())) {
    context.errors.push('코어 exports는 ., ./electron, ./react 세 진입점이어야 합니다.');
  }
}

function checkCycles({ graph, label, errors }) {
  const active = new Set();
  const done = new Set();
  function visit(node, path) {
    if (active.has(node)) {
      errors.push(`순환 참조: ${[...path, node].map(label).join(' -> ')}`);
      return;
    }
    if (done.has(node)) return;
    active.add(node);
    for (const next of graph.get(node) ?? []) visit(next, [...path, node]);
    active.delete(node);
    done.add(node);
  }
  for (const node of graph.keys()) visit(node, []);
}

export function checkBoundaries(root) {
  root = resolve(root);
  const files = [...walk(resolve(root, 'packages')), ...walk(resolve(root, 'apps'))];
  const context = createContext(root, files);
  checkSources(context, files);
  checkManifests(context);
  checkCoreExports(context);
  checkCycles(context);
  return { errors: [...new Set(context.errors)], fileCount: files.filter((file) => sourceExtension.test(file)).length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkBoundaries(process.cwd());
  if (result.errors.length) {
    console.error(result.errors.join('\n'));
    process.exitCode = 1;
  } else console.log(`의존 경계 통과: 소스 ${result.fileCount}개, 위반 0건`);
}
