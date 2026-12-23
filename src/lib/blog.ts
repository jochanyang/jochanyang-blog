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

export async function getAllPostsSorted(): Promise<PostEntry[]> {
  const hidden = getHiddenLogNos();
  const posts = (await getCollection("posts")).filter((p) => !hidden.has(String(p.data.logNo)));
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
