# 조찬양 블로그 (Astro 5 + Pagefind)

`blog.naver.com/jochanyang`의 공개 글을 이관하여 `https://blog.jochanyang.com`에 정적으로 서빙하는 저장소입니다.

## 코드와 런타임 데이터 분리 구조

- **Git 저장소 (`jochanyang/blog`)**: Astro 소스, 레이아웃, 스크립트 등 **코드만** 보관합니다.
- **런타임 데이터 (`/home/djo/data/blog`)**: 네이버 미러링으로 계속 바뀌는 데이터와 이미지를 분리 보관합니다.
  - `data/` → `data/` (`post-list.json`, `failed.json`, `last-sync.json`)
  - `media/` → `media/` (`media/images/...`)
  - `posts/` → `src/content/posts/` (수집된 마크다운 글)
  - `categories.json` → `src/data/categories.json`
- **작업 폴더 ↔ 배포 폴더 분리**:
  - 개발/PR: `/home/djo/workspace/my/blog`
  - 배포 전용 클론(`origin/main`): `/home/djo/deploy/blog`

## 주요 명령어

```bash
# 외부 런타임 데이터 심볼릭 링크 연결 (BLOG_DATA_DIR 재정의 가능)
bash scripts/link-data.sh

# 네이버 블로그 증분 동기화 (새 글만 수집)
node scripts/sync-naver.mjs

# 빌드 + Pagefind 인덱싱 + nginx 배포
bash scripts/deploy.sh

# 원클릭 동기화 + 배포 (배포 클론 /home/djo/deploy/blog 기준)
'/home/djo/script/[agy]blog_sync_deploy.sh'

# 동기화 없이 코드만 재배포
'/home/djo/script/[agy]blog_sync_deploy.sh' --deploy

# 로컬 개발 서버 (이미지는 media/images/ 에서 서빙)
npm run dev
```

## 새 글 직접 작성하기

`/home/djo/data/blog/posts/<slug>.md` (심볼릭 링크 연결 시 `src/content/posts/<slug>.md`) 파일을 추가하고 `bash scripts/deploy.sh`를 실행하면 됩니다.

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
