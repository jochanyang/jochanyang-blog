# 조찬양 블로그 (Astro 5 + Pagefind)

[blog.naver.com/jochanyang](https://blog.naver.com/jochanyang)의 공개 글을 옮겨 와 [blog.jochanyang.com](https://blog.jochanyang.com)에서 정적 사이트로 제공하는 저장소입니다.

- Astro 5 정적 빌드, Tailwind CSS 4
- Pagefind 전문 검색
- 카테고리·태그·아카이브·RSS·사이트맵
- 라이트/다크/시스템 테마 (www.jochanyang.com 과 같은 디자인)

## 코드와 데이터 분리

이 저장소에는 **코드만** 있습니다. 네이버에서 미러링한 글·이미지는 계속 바뀌므로 저장소 밖의 폴더(`BLOG_DATA_DIR`)에 두고, 빌드 전에 심볼릭 링크로 연결합니다.

| 데이터 폴더 (`BLOG_DATA_DIR`) | 저장소 안 위치 | 내용 |
|---|---|---|
| `data/` | `data/` | `post-list.json`, `failed.json`, `last-sync.json` |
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
