import { json } from './util.mjs';

export function validateFeed(feed, testFeed = false) {
  if (feed === null) return null;
  const url = new URL(feed);
  if (url.username || url.password || url.search || url.hash ||
    !(url.protocol === 'https:' || (testFeed && url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
    throw new Error('인증 정보 없는 HTTPS 배포처가 필요합니다. HTTP는 로컬 시험에만 허용합니다.');
  }
  return url.href.endsWith('/') ? url.href : `${url.href}/`;
}

const text = value => typeof value === 'string' && value.length > 0;
const texts = value => Array.isArray(value) && value.length > 0 && value.every(text);

const sections = {
  adapter: config => config.adapter === 'electron',
  app: ({ app }) => [app?.appId, app?.productName, app?.executableName].every(text) && (app.updateFeed === null || text(app.updateFeed)),
  version: config => text(config.version),
  targets: ({ targets }) => Boolean(targets) && Object.values(targets).every(texts),
  electron: ({ electron: e }) => [e?.version, e?.artifactName, e?.modules].every(text) && Array.isArray(e.files) && Boolean(e.nsis),
  platforms: ({ electron: e }) => ['win', 'linux', 'mac'].every(name => texts(e?.platforms?.[name]?.targets)),
  publish: ({ publish }) => publish?.provider === 'github-release' && texts(publish.secrets),
};

// 프로젝트별 값은 설정 파일 하나에만 있다. 모양이 틀리면 빌드 전에 멈춘다.
export function validateConfig(config) {
  const problems = Object.entries(sections).filter(([, ok]) => !ok(config ?? {})).map(([name]) => name);
  if (problems.length) throw new Error(`빌드 설정이 잘못됐습니다: ${problems.join(', ')}`);
  return config;
}

export async function loadConfig(path) {
  return validateConfig(await json(path));
}
