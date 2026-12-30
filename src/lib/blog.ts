import { getCollection, type CollectionEntry } from "astro:content";
import rawCategories from "../data/categories.json";
// 네이버 동기화가 categories.json 을 덮어쓰므로, 네이버 밖에서 온 카테고리(인스타그램 등)는 따로 둔다
import extraCategories from "../data/extra-categories.json";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type PostEntry = CollectionEntry<"posts">;

export interface CategoryMeta {
  categoryNo: string;
  parentCategoryNo: string;
  categoryName: string;
  postCnt: number;
  order: number;
}

export interface CategoryNode extends CategoryMeta {
  actualCount: number;
  totalCount: number; // includes children
  children: CategoryNode[];
}

export const PAGE_SIZE = 20;

/**
 * 숨긴 글 목록: data/hidden.json 의 posts (관리 도구가 쓴다). 파일이 없거나 깨졌으면 숨긴 글 없음.
 * 동기화가 지운 글을 다시 받아 오므로, 글 파일을 지우지 않고 목록으로 뺀다.
 */
export function getHiddenLogNos(): Set<string> {
  try {
    const raw = JSON.parse(fs.readFileSync(path.resolve("data/hidden.json"), "utf-8"));
    return new Set(Array.isArray(raw?.posts) ? raw.posts.map(String) : []);
  } catch {
    return new Set();
  }
}

/** 인스타그램·페이스북에서 가져온 글의 원본 categoryNo 와, 블로그에서 기본으로 넣을 카테고리 이름 */
const SOCIAL_CATEGORY_NO = "instagram";
const SOCIAL_DEFAULT_NAME = "사진";

/**
 * 글별 지정값: data/hidden.json 의 key 목록 (["<logNo>=<값>", ...], 관리 도구가 쓴다).
 *   categories: 지정한 카테고리 번호, titles: 바꾼 제목 (제목에 = 가 있을 수 있어 첫 = 에서만 나눈다)
 * 동기화가 글 파일을 다시 쓰므로 글 파일 대신 이 목록으로 바꾼다.
 */
function getPostOverrides(key: "categories" | "titles"): Map<string, string> {
  try {
    const raw = JSON.parse(fs.readFileSync(path.resolve("data/hidden.json"), "utf-8"));
    const items: string[] = Array.isArray(raw?.[key]) ? raw[key].map(String) : [];
    const out = new Map<string, string>();
    for (const s of items) {
      const i = s.indexOf("=");
      if (i > 0) out.set(s.slice(0, i), s.slice(i + 1));
    }
    return out;
  } catch {
    return new Map();
  }
}

/**
 * 카테고리: 지정한 카테고리 → 인스타그램 글은 '사진' → 원래 카테고리 순으로 정한다. 없어진 카테고리로 지정된 글은 기본값으로 돌아간다.
 * 제목: 관리 콘솔에서 바꾼 제목이 있으면 그것을 쓴다.
 */
function applyOverrides(posts: PostEntry[]): PostEntry[] {
  const byNo = new Map(getCategoriesList().map((c) => [c.categoryNo, c]));
  const overrides = getPostOverrides("categories");
  const titles = getPostOverrides("titles");
  const socialDefault = getSocialDefaultCategory();
  return posts.map((p) => {
    const logNo = String(p.data.logNo);
    const cat =
      byNo.get(overrides.get(logNo) ?? "") ??
      (p.data.categoryNo === SOCIAL_CATEGORY_NO ? socialDefault : undefined);
    const title = titles.get(logNo)?.trim();
    if (!cat && !title) return p;
    const parent = cat ? byNo.get(cat.parentCategoryNo) : undefined;
    return {
      ...p,
      data: {
        ...p.data,
        ...(title ? { title } : {}),
        ...(cat
          ? {
              categoryNo: cat.categoryNo,
              categoryName: cat.categoryName,
              parentCategoryNo: parent?.categoryNo ?? "",
              parentCategoryName: parent?.categoryName ?? "",
            }
          : {}),
      },
    };
  });
}

/** 인스타그램 글을 넣을 '사진' 카테고리. 네이버에 없으면 undefined (예전처럼 '인스타그램' 카테고리를 쓴다) */
export function getSocialDefaultCategory(): CategoryMeta | undefined {
  return (rawCategories as CategoryMeta[]).find((c) => c.categoryName === SOCIAL_DEFAULT_NAME);
}

export async function getAllPostsSorted(): Promise<PostEntry[]> {
  const hidden = getHiddenLogNos();
  const posts = applyOverrides((await getCollection("posts")).filter((p) => !hidden.has(String(p.data.logNo))));
  return posts.sort((a, b) => {
    const da = new Date(a.data.date).getTime() || 0;
    const db = new Date(b.data.date).getTime() || 0;
    if (db !== da) return db - da;
    return String(b.data.logNo).localeCompare(String(a.data.logNo), "en", { numeric: true });
  });
}

export function getCategoriesList(): CategoryMeta[] {
  const base = rawCategories as CategoryMeta[];
  const known = new Set(base.map((c) => c.categoryNo));
  // '사진'이 있으면 인스타그램 글은 그리로 들어가므로 '인스타그램' 카테고리는 만들지 않는다
  if (getSocialDefaultCategory()) known.add(SOCIAL_CATEGORY_NO);
  return [...base, ...(extraCategories as CategoryMeta[]).filter((c) => !known.has(c.categoryNo))];
}

export function buildCategoryTree(posts: PostEntry[]): {
  tree: CategoryNode[];
  byNo: Map<string, CategoryNode>;
  descendants: Map<string, Set<string>>;
} {
  const directCounts = new Map<string, number>();
  for (const p of posts) {
    const no = p.data.categoryNo || "";
    if (no) directCounts.set(no, (directCounts.get(no) || 0) + 1);
  }

  const byNo = new Map<string, CategoryNode>();
  const cats = getCategoriesList();
  for (const c of cats) {
    byNo.set(c.categoryNo, {
      ...c,
      actualCount: directCounts.get(c.categoryNo) || 0,
      totalCount: directCounts.get(c.categoryNo) || 0,
      children: [],
    });
  }

  const tree: CategoryNode[] = [];
  for (const node of byNo.values()) {
    if (node.parentCategoryNo && byNo.has(node.parentCategoryNo)) {
      byNo.get(node.parentCategoryNo)!.children.push(node);
    } else {
      tree.push(node);
    }
  }

  const descendants = new Map<string, Set<string>>();
  for (const node of byNo.values()) {
    const ids = new Set<string>([node.categoryNo]);
    let childSum = 0;
    for (const ch of node.children) {
      ids.add(ch.categoryNo);
      childSum += ch.actualCount;
    }
    node.totalCount = node.actualCount + childSum;
    descendants.set(node.categoryNo, ids);
  }

  return { tree, byNo, descendants };
}

/**
 * URL- & filesystem-safe deterministic slug for any tag (handles Korean, spaces, `/`, `%`, `?`, `#`, etc.).
 */
export function tagToSlug(tag: string): string {
  const normalized = tag.trim().toLowerCase();
  const safe = normalized
    .replace(/[\s/\\?%*:|"<>#&+=.~]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  const hash = crypto.createHash("sha1").update(normalized).digest("hex").slice(0, 8);
  return safe ? `${safe}-${hash}` : `tag-${hash}`;
}

export interface TagBucket {
  tag: string;
  slug: string;
  posts: PostEntry[];
}

/** 태그 페이지 검색 노출 기준: 글이 이만큼 이상인 태그만 색인(나머지는 noindex), 사이트맵에도 같은 기준 */
export const TAG_INDEX_MIN = 3;

export function buildTagBuckets(posts: PostEntry[]): TagBucket[] {
  const map = new Map<string, TagBucket>();
  for (const p of posts) {
    for (const raw of p.data.tags || []) {
      const tag = raw.trim();
      if (!tag) continue;
      const slug = tagToSlug(tag);
      let bucket = map.get(slug);
      if (!bucket) {
        bucket = { tag, slug, posts: [] };
        map.set(slug, bucket);
      }
      bucket.posts.push(p);
    }
  }
  return Array.from(map.values()).sort((a, b) => {
    if (b.posts.length !== a.posts.length) return b.posts.length - a.posts.length;
    return a.tag.localeCompare(b.tag, "ko");
  });
}

export function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}.${m}.${day}`;
}

export function formatDateTime(iso: string): string {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (m) {
    return `${m[1]}.${m[2]}.${m[3]} ${m[4]}:${m[5]}`;
  }
  return formatDate(iso);
}

export function getYear(iso: string): string {
  const m = iso.match(/^(\d{4})/);
  return m ? m[1] : "기타";
}

/**
 * 동영상(인스타그램·페이스북 vNNN.mp4) 포스터: media/images/<글>/vNNN.poster.jpg (서버 배포 때 만든다, 없을 수 있다)
 */
const VIDEO_SRC_RE = /\/images\/([A-Za-z0-9_-]+)\/(v\d{3})\.(?:mp4|mov)/g;

function videoPoster(logNo: string, stem: string): string | null {
  const rel = `${logNo}/${stem}.poster.jpg`;
  return fs.existsSync(path.resolve("media/images", rel)) ? `/images/${rel}` : null;
}

/** 목록·공유용 섬네일: 글 섬네일이 없으면 첫 동영상 포스터. video 는 글에 동영상이 있는지 (▶ 표시) */
export function postThumb(post: PostEntry): { src: string | null; video: boolean } {
  const m = [...(post.body || "").matchAll(VIDEO_SRC_RE)];
  let src = post.data.thumbnail ?? null;
  if (!src) {
    for (const x of m) {
      src = videoPoster(x[1], x[2]);
      if (src) break;
    }
  }
  return { src, video: m.length > 0 };
}

/** 글 본문 <video> 에 포스터를 붙인다 (포스터가 있을 때만, 없으면 #t=0.1 첫 장면 그대로) */
export function withVideoPosters(html: string): string {
  return html.replace(/<video\b([^>]*)>(\s*<source\s+src="\/images\/([A-Za-z0-9_-]+)\/(v\d{3})\.(?:mp4|mov)[^"]*")/g,
    (all, attrs: string, rest: string, logNo: string, stem: string) => {
      if (/\bposter=/.test(attrs)) return all;
      const poster = videoPoster(logNo, stem);
      return poster ? `<video${attrs} poster="${poster}">${rest}` : all;
    });
}
