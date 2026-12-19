#!/usr/bin/env bash
set -euo pipefail
version=${1:?Specify a release version}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ -z $(git status --porcelain) ]] || { echo '커밋되지 않은 변경이 있습니다.' >&2; exit 1; }
source_url=https://github.com/zerossin/wikirim-rimi.git
commit=$(git rev-parse HEAD)
[[ $(git ls-remote "$source_url" refs/heads/main | cut -f1) == "$commit" ]] || { echo '공개 main과 다른 커밋입니다.' >&2; exit 1; }
mkdir -p out/windows
dest="$PWD/out/windows/$version"
[[ ! -e "$dest" ]]
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
unset GH_TOKEN GITHUB_TOKEN NODE_OPTIONS RIMI_PREVIEW_ORIGIN RIMI_F1_ORIGIN
git clone -q --depth=1 --single-branch --branch main "$source_url" "$tmp/src"
(
  cd "$tmp/src"
  [[ $(git rev-parse HEAD) == "$commit" ]]
  npm ci --no-audit --no-fund --prefer-offline
  npm run build
  npm run build -w @companion/wikirim
  npm run check
  node --test tests/c0/*.test.mjs tests/update/{controller,dependencies,package}.test.mjs
  RIMI_RELEASE_COMMIT="$commit" node scripts/packaging/windows.mjs "$version"
)
mv "$tmp/src/out/windows/$version" "$dest"
