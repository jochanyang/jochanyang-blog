#!/bin/bash
# 빌드 → Pagefind 색인 → 정적 파일 배포
#
# 환경 변수
#   BLOG_DEPLOY_DIR  (필수) 배포할 웹 루트 폴더. 사이트 파일과 images/ 가 이 아래로 복사된다.
#   BLOG_DATA_DIR    (선택) 저장소 밖에 둔 런타임 데이터 폴더. 지정하면 먼저 심볼릭 링크로 연결한다 (scripts/link-data.sh).
set -euo pipefail

# nvm 으로 설치한 node 가 있으면 가장 최신 버전을 쓴다 (cron 처럼 PATH 가 짧은 환경 대비)
NVM_BIN=$(ls -d "${NVM_DIR:-$HOME/.nvm}"/versions/node/*/bin 2>/dev/null | sort -V | tail -n 1 || true)
export PATH="${NVM_BIN:+${NVM_BIN}:}${PATH:-/usr/local/bin:/usr/bin:/bin}"
export ASTRO_TELEMETRY_DISABLED=1

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEPLOY_DIR="${BLOG_DEPLOY_DIR:?BLOG_DEPLOY_DIR(배포할 웹 루트 폴더)를 지정하세요}"

cd "$ROOT"

if [ -n "${BLOG_DATA_DIR:-}" ]; then
    echo "[0/4] Linking runtime data from $BLOG_DATA_DIR ..."
    bash "$ROOT/scripts/link-data.sh"
fi

echo "[1/4] Astro build..."
npm run build

echo "[2/4] Pagefind indexing..."
npx pagefind --site dist

echo "[3/4] Syncing site files to $DEPLOY_DIR ..."
mkdir -p "$DEPLOY_DIR/images"
rsync -rlt --delete --exclude=/images/ dist/ "$DEPLOY_DIR/"

echo "[4/4] Syncing media/images to $DEPLOY_DIR/images ..."
# 숨긴 글(data/hidden.json 의 posts)의 사진 폴더는 배포하지 않는다 (이미 배포된 것도 지운다)
HIDDEN_EXCLUDE=$(mktemp)
trap 'rm -f "$HIDDEN_EXCLUDE"' EXIT
node -e '
const fs = require("fs");
let posts = [];
try { posts = JSON.parse(fs.readFileSync("data/hidden.json", "utf-8")).posts || []; } catch {}
for (const p of posts) if (/^[A-Za-z0-9_-]+$/.test(String(p))) console.log("/" + p + "/");
' > "$HIDDEN_EXCLUDE"
[ -s "$HIDDEN_EXCLUDE" ] && echo "  숨긴 글 사진 폴더 $(wc -l < "$HIDDEN_EXCLUDE")개 제외"
rsync -rlt --delete --delete-excluded --exclude-from="$HIDDEN_EXCLUDE" media/images/ "$DEPLOY_DIR/images/"

chmod -R a+rX "$DEPLOY_DIR"

echo "Deploy complete: $DEPLOY_DIR"
