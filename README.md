# 조찬양 블로그 (Astro 5 + Pagefind)

`blog.naver.com/jochanyang`의 공개 글을 이관하여 `https://blog.jochanyang.com`에 정적으로 서빙하는 저장소입니다.

## 주요 명령어

```bash
# 네이버 블로그 증분 동기화 (새 글만 수집)
node scripts/sync-naver.mjs

# 빌드 + Pagefind 인덱싱 + nginx 배포
bash scripts/deploy.sh

# 원클릭 동기화 + 배포
'/home/djo/script/[agy]blog_sync_deploy.sh'

# 동기화 없이 재배포만
'/home/djo/script/[agy]blog_sync_deploy.sh' --deploy

# 로컬 개발 서버 (이미지는 media/images/ 에서 서빙)
npm run dev
```

## 새 글 직접 작성하기

`src/content/posts/<slug>.md` 파일을 추가하고 `bash scripts/deploy.sh`를 실행하면 됩니다.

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
