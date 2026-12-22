#!/usr/bin/env bash
# 저장소 밖에 둔 런타임 데이터(BLOG_DATA_DIR)를 이 체크아웃에 심볼릭 링크로 연결한다
# 코드(Git)와 계속 바뀌는 미러링 데이터를 분리하기 위함.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA_HOME="${BLOG_DATA_DIR:?BLOG_DATA_DIR(런타임 데이터 폴더)를 지정하세요}"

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
