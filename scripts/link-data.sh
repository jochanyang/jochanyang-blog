#!/usr/bin/env bash
# Link external runtime blog data (BLOG_DATA_DIR, default /home/djo/data/blog)
# into this repository checkout so code (Git) and mirrored data stay separated.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA_HOME="${BLOG_DATA_DIR:-/home/djo/data/blog}"

if [ ! -d "$DATA_HOME" ]; then
    echo "BLOG_DATA_DIR 없음: $DATA_HOME" >&2
    exit 1
fi

link_path() {
    local src="$1"
    local dst="$2"
    if [ ! -e "$src" ]; then
        echo "원본 데이터 없음: $src" >&2
        exit 1
    fi
    if [ -L "$dst" ] && [ "$(readlink -f "$dst")" = "$(readlink -f "$src")" ]; then
        return 0
    fi
    mkdir -p "$(dirname "$dst")"
    rm -rf "$dst"
    ln -s "$src" "$dst"
}

mkdir -p "$DATA_HOME/data" "$DATA_HOME/media/images" "$DATA_HOME/posts"
[ -f "$DATA_HOME/categories.json" ] || echo '[]' > "$DATA_HOME/categories.json"

link_path "$DATA_HOME/data"            "$ROOT/data"
link_path "$DATA_HOME/media"           "$ROOT/media"
link_path "$DATA_HOME/posts"           "$ROOT/src/content/posts"
link_path "$DATA_HOME/categories.json" "$ROOT/src/data/categories.json"

echo "Linked blog data from $DATA_HOME -> $ROOT"
