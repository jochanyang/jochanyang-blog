#!/bin/bash
# Build Astro blog, generate Pagefind index, and deploy to nginx html/blog
set -euo pipefail

NVM_BIN=$(ls -d /home/djo/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -n 1 || true)
export PATH="${NVM_BIN:+${NVM_BIN}:}/usr/local/bin:/usr/bin:/bin"
export ASTRO_TELEMETRY_DISABLED=1

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEPLOY_DIR="/home/djo/docker/volumes/nginx/html/blog"

cd "$ROOT"

if [ -d "${BLOG_DATA_DIR:-/home/djo/data/blog}" ] && [ -x "$ROOT/scripts/link-data.sh" ]; then
    echo "[0/4] Linking runtime data from ${BLOG_DATA_DIR:-/home/djo/data/blog} ..."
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
rsync -rlt --delete media/images/ "$DEPLOY_DIR/images/"

chmod -R a+rX "$DEPLOY_DIR"

echo "Deploy complete: $DEPLOY_DIR"
