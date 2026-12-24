# 조찬양 블로그 (Astro 5 + Pagefind)

[blog.naver.com/jochanyang](https://blog.naver.com/jochanyang)의 공개 글(과 인스타그램 게시물)을 옮겨 와 [blog.jochanyang.com](https://blog.jochanyang.com)에서 정적 사이트로 제공하는 저장소입니다.

- Astro 5 정적 빌드, Tailwind CSS 4
- Pagefind 전문 검색
- 카테고리·태그·아카이브·RSS·사이트맵
- 글 목록 무한 스크롤 (JS 가 꺼져 있으면 페이지 번호로 이동)
- 라이트/다크/시스템 테마 (www.jochanyang.com 과 같은 디자인)

## 코드와 데이터 분리

이 저장소에는 **코드만** 있습니다. 네이버에서 미러링한 글·이미지는 계속 바뀌므로 저장소 밖의 폴더(`BLOG_DATA_DIR`)에 두고, 빌드 전에 심볼릭 링크로 연결합니다.

| 데이터 폴더 (`BLOG_DATA_DIR`) | 저장소 안 위치 | 내용 |
|---|---|---|
| `data/` | `data/` | `post-list.json`, `failed.json`, `last-sync.json`, `instagram-last-sync.json`, `instagram-state.json`, `hidden.json`(숨긴 글) |
| `media/` | `media/` | 글 이미지 (`media/images/<logNo>/...`) |
| `posts/` | `src/content/posts/` | 수집한 글 (마크다운) |
| `categories.json` | `src/data/categories.json` | 카테고리 목록 |

연결된 경로는 `.gitignore`로 제외되어 커밋되지 않습니다.

## 사용법

```bash
npm ci

# 런타임 데이터 연결
BLOG_DATA_DIR=/path/to/blog-data bash scripts/link-data.sh

# 네이버 블로그 증분 동기화 (새 글만 수집)
node scripts/sync-naver.mjs

# 로컬 개발 서버 (이미지는 media/images/ 에서 응답)
npm run dev

# 빌드 + Pagefind 색인 + 배포 (웹 루트로 rsync)
BLOG_DEPLOY_DIR=/path/to/webroot/blog BLOG_DATA_DIR=/path/to/blog-data bash scripts/deploy.sh
```

운영 서버에서는 별도의 운영 저장소에 있는 스크립트가 주기적으로 동기화·배포를 실행하며, 위 환경 변수를 넘겨 줍니다.

## 인스타그램 가져오기

`scripts/sync-instagram.mjs`가 인스타그램 게시물을 글(`categoryNo: instagram`)로 만듭니다. 블로그에는 **'사진' 카테고리**로 나오고, 글마다 다른 카테고리로 바꿀 수 있습니다(아래 '카테고리 바꾸기'). 게시물 하나가 글 하나(`logNo: ig-<게시 시각 unix 초>`)가 되고, 사진은 `media/images/ig-.../`에 저장됩니다. 동영상은 미리보기 이미지와 원문 링크로 대신합니다.

```bash
# API (Instagram API - Instagram 로그인 장기 토큰, 프로페셔널 계정)
INSTAGRAM_ACCESS_TOKEN=... node scripts/sync-instagram.mjs --quick   # 첫 페이지에서 새 글만
INSTAGRAM_ENV_FILE=/path/to/instagram.env node scripts/sync-instagram.mjs --prune   # 전체: 새 글·캡션 수정·삭제 반영

# 데이터 내보내기(설정 > 내 정보 다운로드, JSON 형식) 가져오기 — 인스타그램·페이스북 자동 구분
node scripts/sync-instagram.mjs --import-export /path/to/instagram-export.zip
node scripts/sync-instagram.mjs --import-export /path/to/facebook-export.zip
```

- 페이스북 내보내기(`your_posts…_N.json`)는 사진이 있는 글만 `fb-<시각>`으로 똑같이 넣습니다. 인스타그램에서 같이 올린 글(요약이 같고 6시간 안, 글 없는 사진은 1분 안)은 건너뜁니다.

- API 와 내보내기는 게시 시각(±2초)으로 같은 게시물을 맞춰 중복을 만들지 않습니다. 내보내기로 가져온 글은 API 가 같은 게시물을 찾으면 원문 링크가 붙습니다.
- `--prune`은 API 로 확인된 적 있는 글(`instagramId`)만 지우고, 목록이 직전보다 10% 넘게 줄면 한 번 건너뜁니다.
- 네이버에 '사진' 카테고리가 없으면 `src/data/extra-categories.json`의 '인스타그램' 카테고리를 씁니다.

## 글 숨기기

`data/hidden.json`의 `posts`에 적힌 `logNo`는 빌드에서 빠집니다(목록·글 페이지·RSS·사이트맵·검색). 동기화가 지운 글을 다시 받아 오므로 글 파일은 지우지 않고 이 목록으로 숨깁니다. 운영 서버에서는 관리 콘솔이 이 파일을 고칩니다.

```json
{ "posts": ["223456789012"], "photoPosts": [], "photos": [] }
```

`photoPosts`·`photos`는 사진 사이트(jochanyang-photo)만 씁니다.

## 카테고리 바꾸기

`data/hidden.json`의 `categories`에 `"<logNo>=<categoryNo>"`를 넣으면 그 글의 카테고리가 바뀝니다. 동기화가 글 파일을 다시 써도 유지되고, 없어진 카테고리를 가리키면 기본 카테고리로 돌아갑니다. 운영 서버에서는 관리 콘솔이 고칩니다.

```json
{ "categories": ["ig-1700000000=39"] }
```

## 새 글 직접 작성하기

`BLOG_DATA_DIR/posts/<slug>.md`(링크 연결 후에는 `src/content/posts/<slug>.md`)를 추가하고 배포하면 됩니다.

```markdown
---
title: "제목"
logNo: "unique-slug"
date: "2026-12-19T18:00:00+09:00"
categoryNo: "89"
categoryName: "작업메모"
tags: ["tag1", "tag2"]
excerpt: "요약"
thumbnail: null
editor: "markdown"
---

본문 마크다운...
```
