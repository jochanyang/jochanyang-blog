#!/usr/bin/env node
/**
 * Instagram -> Astro 블로그 '인스타그램' 카테고리 동기화
 *
 * 게시물 하나를 글 하나(logNo = "ig-<게시 시각 unix 초>")로 만들고 사진은 media/images/<logNo>/ 에 저장한다.
 * API 와 데이터 내보내기(ZIP)가 같은 게시물을 중복으로 만들지 않도록 게시 시각으로 맞춘다.
 *
 * 사용법:
 *   node scripts/sync-instagram.mjs                    # API 전체 목록: 새 글 추가 + 바뀐 캡션 반영
 *   node scripts/sync-instagram.mjs --quick            # API 첫 페이지만: 새 글만 추가
 *   node scripts/sync-instagram.mjs --prune            # (전체 목록과 함께) 인스타그램에서 지운 게시물 삭제
 *   node scripts/sync-instagram.mjs --import-export <폴더|ZIP>   # 데이터 내보내기(JSON 형식) 가져오기
 *        인스타그램 내보내기(posts_N.json)와 페이스북 내보내기(your_posts…_N.json)를 알아서 구분한다.
 *        페이스북 글은 "fb-<시각>" 으로 같은 '인스타그램' 카테고리에 넣는다.
 *        동영상(mp4·mov)도 media/images/<logNo>/v001.mp4 처럼 복사해 글 안에서 재생한다(인스타그램 릴스·IGTV 포함).
 *        이미 있는 글에 동영상이 빠져 있으면(예전 가져오기·API 글) 동영상만 덧붙인다.
 *        인스타그램에서 페이스북으로 같이 올린 글(요약이 같고 6시간 안, 글 없는 사진은 1분 안)은 건너뛴다.
 *   node scripts/sync-instagram.mjs --dry-run          # 파일을 쓰지 않고 결과만 출력
 *
 * 토큰 (API 모드):
 *   INSTAGRAM_ACCESS_TOKEN  Instagram API(Instagram 로그인) 장기 사용자 토큰
 *   INSTAGRAM_ENV_FILE      또는 INSTAGRAM_ACCESS_TOKEN=... 줄이 있는 파일 경로
 *   INSTAGRAM_GRAPH_BASE    (선택) 기본 https://graph.instagram.com
 *
 * 결과: data/instagram-last-sync.json ({ changed, added, updated, pruned, failed, total, addedTitles })
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DATA_DIR = path.join(ROOT, "data");
const POSTS_DIR = path.join(ROOT, "src", "content", "posts");
const MEDIA_IMAGES_DIR = path.join(ROOT, "media", "images");
const LAST_SYNC_FILE = path.join(DATA_DIR, "instagram-last-sync.json");
const STATE_FILE = path.join(DATA_DIR, "instagram-state.json");

export const CATEGORY_NO = "instagram";
export const CATEGORY_NAME = "인스타그램";
const LOGNO_PREFIX = "ig-";
const FB_PREFIX = "fb-";
const CROSSPOST_WINDOW = 6 * 3600; // 같은 요약문이면 같은 글로 보는 시간 차(초)
const CROSSPOST_WINDOW_NO_TEXT = 60; // 글 없는 사진 게시물
const GRAPH_BASE = (process.env.INSTAGRAM_GRAPH_BASE || "https://graph.instagram.com").replace(/\/+$/, "");
const MEDIA_FIELDS =
  "id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,children{id,media_type,media_url,thumbnail_url}";
const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif"]);
const VIDEO_EXTS = new Set([".mp4", ".mov"]);
// .mov 에 video/quicktime 을 적으면 Chrome·Firefox 가 재생을 시도하지 않으므로 mp4 만 type 을 적는다
const VIDEO_TYPES = { ".mp4": "video/mp4" };
const TS_TOLERANCE = 2; // API 와 내보내기의 게시 시각 차이 허용(초)

// --- CLI ---
const args = process.argv.slice(2);
const hasFlag = (n) => args.includes(`--${n}`);
function getOpt(n) {
  const i = args.indexOf(`--${n}`);
  return i !== -1 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : null;
}
const OPT_QUICK = hasFlag("quick");
const OPT_PRUNE = hasFlag("prune");
const OPT_DRY = hasFlag("dry-run");
const OPT_IMPORT = getOpt("import-export");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- 공통 유틸 ---
function redact(s) {
  return String(s).replace(/access_token=[^&\s"']+/g, "access_token=***");
}

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function escapeHtmlAttr(s) {
  return escapeHtml(s).replace(/"/g, "&quot;");
}

/** 내보내기 JSON 은 UTF-8 바이트를 latin1 글자로 적어 둔다(예: "ì\u0095\u0088"). 되돌린다. */
export function fixMetaText(s) {
  if (typeof s !== "string" || !s) return s || "";
  if (![...s].every((ch) => ch.codePointAt(0) <= 0xff)) return s;
  if (!/[\u0080-ÿ]/.test(s)) return s;
  const decoded = Buffer.from(s, "latin1").toString("utf8");
  return decoded.includes("�") ? s : decoded;
}

/** unix 초 -> "YYYY-MM-DDTHH:mm:ss+09:00" (네이버 글과 같은 KST 표기) */
export function toKstIso(sec) {
  const d = new Date((sec + 9 * 3600) * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return (
    `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}` +
    `T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}+09:00`
  );
}

/** API 시각 "2024-05-01T12:34:56+0000" -> unix 초 */
export function parseApiTimestamp(ts) {
  const norm = String(ts || "").replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  const ms = Date.parse(norm);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

export function extractHashtags(caption) {
  const tags = [];
  for (const m of String(caption || "").matchAll(/#([\p{L}\p{N}_]+)/gu)) {
    const t = m[1].trim();
    if (t && !tags.includes(t)) tags.push(t);
  }
  return tags.slice(0, 30);
}

function captionWithoutTags(caption) {
  return String(caption || "")
    .replace(/#[\p{L}\p{N}_]+/gu, "")
    .replace(/[ \t]+/g, " ");
}

function firstCaptionLine(caption) {
  return captionWithoutTags(caption)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => /[\p{L}\p{N}]/u.test(l)); // "." 처럼 문장부호뿐인 줄은 제목으로 쓰지 않는다
}

export function makeTitle(caption, sec, source = "") {
  const line = firstCaptionLine(caption);
  if (line) return line.length > 50 ? line.slice(0, 50).trimEnd() + "…" : line;
  const tags = extractHashtags(caption);
  if (tags.length) return tags.map((t) => `#${t}`).join(" ");
  const d = toKstIso(sec);
  const label = source === "facebook" ? "페이스북" : "인스타그램";
  return `${label} ${d.slice(0, 4)}.${d.slice(5, 7)}.${d.slice(8, 10)}`;
}

export function makeExcerpt(caption) {
  const text = captionWithoutTags(caption).replace(/\s+/g, " ").trim();
  return text.length > 150 ? text.slice(0, 150).trimEnd() + "…" : text;
}

/** 원문 주소는 인스타그램 https 주소만 쓴다 */
export function safePermalink(url) {
  return typeof url === "string" && /^https:\/\/(www\.)?instagram\.com\//.test(url) ? url : null;
}

function captionHtml(caption) {
  const paras = String(caption || "")
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  return paras.map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`).join("\n");
}

/**
 * 글 파일 내용을 만든다.
 * post: { logNo, sec, caption, images: ["001.jpg", ...], videos: ["v001.mp4", ...], hasVideo, permalink, instagramId, source }
 */
export function renderPost(post) {
  const title = makeTitle(post.caption, post.sec, post.source);
  const imgs = post.images
    .map(
      (f) =>
        `<img src="${escapeHtmlAttr(`/images/${post.logNo}/${f}`)}" alt="${escapeHtmlAttr(title)}" loading="lazy" decoding="async">`
    )
    .join("<br>\n");
  const parts = [`<div class="instagram-post">`];
  if (imgs) parts.push(`<p>${imgs}</p>`);
  const videos = post.videos || [];
  if (videos.length) parts.push(videosHtml(post.logNo, videos));
  else if (post.hasVideo) {
    parts.push(
      post.permalink
        ? `<div class="naver-fallback">동영상 · <a href="${escapeHtmlAttr(post.permalink)}" target="_blank" rel="noopener noreferrer">인스타그램에서 보기 ↗</a></div>`
        : `<div class="naver-fallback">동영상은 ${post.source === "facebook" ? "페이스북" : "인스타그램"}에서 볼 수 있습니다.</div>`
    );
  }
  const tags = extractHashtags(post.caption);
  const tagOnly = !firstCaptionLine(post.caption) && tags.length > 0;
  const cap = tagOnly ? "" : captionHtml(post.caption);
  if (cap) parts.push(cap);
  parts.push(`</div>`);

  const fm = [
    "---",
    `title: ${JSON.stringify(title)}`,
    `logNo: ${JSON.stringify(post.logNo)}`,
    `date: ${JSON.stringify(toKstIso(post.sec))}`,
    `categoryNo: ${JSON.stringify(CATEGORY_NO)}`,
    `categoryName: ${JSON.stringify(CATEGORY_NAME)}`,
    `parentCategoryNo: ""`,
    `parentCategoryName: ""`,
    `tags: ${JSON.stringify(tags)}`,
    `excerpt: ${JSON.stringify(tagOnly ? "" : makeExcerpt(post.caption))}`,
    `thumbnail: ${post.images.length ? JSON.stringify(`/images/${post.logNo}/${post.images[0]}`) : "null"}`,
    `editor: "legacy"`,
  ];
  if (post.permalink) fm.push(`instagramUrl: ${JSON.stringify(post.permalink)}`);
  if (post.instagramId) fm.push(`instagramId: ${JSON.stringify(String(post.instagramId))}`);
  fm.push(`instagramSource: ${JSON.stringify(post.source)}`);
  fm.push("---");
  return fm.join("\n") + "\n\n" + parts.join("\n") + "\n";
}

/** 글 안에서 재생할 동영상 태그 (기존 글에 덧붙일 때도 같은 모양을 쓴다) */
export function videosHtml(logNo, videos) {
  return videos
    .map((f) => {
      const type = VIDEO_TYPES[path.extname(f).toLowerCase()];
      return `<p><video class="instagram-video" controls preload="metadata" playsinline><source src="${escapeHtmlAttr(`/images/${logNo}/${f}#t=0.1`)}"${type ? ` type="${type}"` : ""}></video></p>`;
    })
    .join("\n");
}

// --- 기존 글 색인 ---
function readFrontmatterValue(content, key) {
  const m = content.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return m[1].trim();
  }
}

/**
 * 기존 인스타그램 글 색인
 *   entries: [{ logNo, sec, file, content, instagramId, source }]
 *   byId:    instagramId -> entry (API 로 확인된 글)
 *   bySec:   게시 시각 -> entry[] (같은 초에 여러 글이 있을 수 있다)
 */
function newIndex() {
  return { entries: [], byId: new Map(), bySec: new Map() };
}

function addEntry(idx, e) {
  idx.entries.push(e);
  if (e.instagramId) idx.byId.set(String(e.instagramId), e);
  if (!idx.bySec.has(e.sec)) idx.bySec.set(e.sec, []);
  idx.bySec.get(e.sec).push(e);
}

function nearBySec(idx, sec) {
  const out = [];
  for (let d = 0; d <= TS_TOLERANCE; d++) {
    out.push(...(idx.bySec.get(sec - d) || []));
    if (d) out.push(...(idx.bySec.get(sec + d) || []));
  }
  return out;
}

/** API 게시물에 해당하는 기존 글: id 가 같은 글, 없으면 아직 id 가 없는(내보내기) 글 중 게시 시각이 맞는 글 */
function findForApi(idx, sec, id) {
  if (id && idx.byId.has(String(id))) return idx.byId.get(String(id));
  return nearBySec(idx, sec).find((e) => !e.instagramId && e.logNo.startsWith(LOGNO_PREFIX)) || null;
}

/** 내보내기 게시물이 이미 있는지 (같은 출처 접두사의 API 글 또는 이전 가져오기) */
function findForExport(idx, sec, prefix = LOGNO_PREFIX) {
  return nearBySec(idx, sec).find((e) => e.logNo.startsWith(prefix)) || null;
}

/** 페이스북 글이 인스타그램에서 같이 올린 글인지: 요약문이 같고 6시간 안, 글이 없으면 1분 안 */
export function findCrosspost(idx, sec, caption) {
  const ex = makeExcerpt(caption);
  for (const e of idx.entries) {
    if (!e.logNo.startsWith(LOGNO_PREFIX)) continue;
    const diff = Math.abs(e.sec - sec);
    if (ex ? diff <= CROSSPOST_WINDOW && e.excerpt === ex : !e.excerpt && diff <= CROSSPOST_WINDOW_NO_TEXT) return e;
  }
  return null;
}

async function loadExisting() {
  const idx = newIndex();
  if (!fs.existsSync(POSTS_DIR)) return idx;
  for (const name of await fsp.readdir(POSTS_DIR)) {
    if (!(name.startsWith(LOGNO_PREFIX) || name.startsWith(FB_PREFIX)) || !name.endsWith(".md")) continue;
    const file = path.join(POSTS_DIR, name);
    const content = await fsp.readFile(file, "utf-8");
    const logNo = name.slice(0, -3);
    const m = logNo.match(/^(?:ig|fb)-(\d+)(?:-\d+)?$/);
    if (!m) continue;
    addEntry(idx, {
      logNo,
      sec: Number(m[1]),
      excerpt: readFrontmatterValue(content, "excerpt") || "",
      file,
      content,
      instagramId: readFrontmatterValue(content, "instagramId"),
      source: readFrontmatterValue(content, "instagramSource"),
    });
  }
  return idx;
}

async function listImages(logNo) {
  const dir = path.join(MEDIA_IMAGES_DIR, logNo);
  if (!fs.existsSync(dir)) return [];
  // vNNN.* 는 동영상과 그 포스터(vNNN.poster.jpg, 서버 배포 때 생성)라 사진이 아니다
  return (await fsp.readdir(dir))
    .filter((f) => IMAGE_EXTS.has(path.extname(f).toLowerCase()) && !/^v\d{3}\./i.test(f))
    .sort();
}

async function listVideos(logNo) {
  const dir = path.join(MEDIA_IMAGES_DIR, logNo);
  if (!fs.existsSync(dir)) return [];
  return (await fsp.readdir(dir)).filter((f) => VIDEO_EXTS.has(path.extname(f).toLowerCase())).sort();
}

async function writeAtomic(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await fsp.writeFile(tmp, data);
  await fsp.rename(tmp, file);
}

// --- Instagram API ---
function loadToken() {
  if (process.env.INSTAGRAM_ACCESS_TOKEN) return process.env.INSTAGRAM_ACCESS_TOKEN.trim();
  const envFile = process.env.INSTAGRAM_ENV_FILE;
  if (envFile && fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, "utf-8").split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?INSTAGRAM_ACCESS_TOKEN\s*=\s*(.*)$/);
      if (m) return m[1].trim().replace(/^(['"])(.*)\1$/, "$2");
    }
  }
  return "";
}

async function apiGet(url, { retries = 3 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      const text = await res.text();
      let body = null;
      try {
        body = JSON.parse(text);
      } catch {
        /* JSON 아님 */
      }
      if (res.ok && body) return body;
      const apiErr = body?.error;
      const msg = apiErr ? `${apiErr.type || "error"} ${apiErr.code || ""}: ${apiErr.message || ""}` : `HTTP ${res.status}`;
      // 토큰 문제(190)·권한 문제(10, 200번대)는 다시 해도 소용없다
      if (apiErr && (apiErr.code === 190 || apiErr.code === 10 || (apiErr.code >= 200 && apiErr.code < 300))) {
        const e = new Error(`Instagram API 인증/권한 오류 (${msg.trim()}). 토큰을 확인하세요.`);
        e.fatal = true;
        throw e;
      }
      lastErr = new Error(`Instagram API 실패: ${msg.trim()}`);
      if (res.status < 500 && res.status !== 429) {
        lastErr.fatal = true; // 4xx 는 다시 해도 같다
        throw lastErr;
      }
    } catch (err) {
      if (err.fatal) throw new Error(redact(err.message));
      lastErr = err;
    } finally {
      clearTimeout(timer); // 본문을 다 받을 때까지 시간 제한 유지
    }
    if (attempt < retries - 1) await sleep(1000 * 2 ** attempt);
  }
  throw new Error(redact(lastErr?.message || lastErr));
}

async function fetchMediaList(token, { quick }) {
  const items = [];
  let url = `${GRAPH_BASE}/me/media?fields=${encodeURIComponent(MEDIA_FIELDS)}&limit=50&access_token=${encodeURIComponent(token)}`;
  let pages = 0;
  let truncated = false;
  while (url) {
    const body = await apiGet(url);
    items.push(...(body.data || []));
    pages++;
    const next = body.paging?.next || null;
    if (quick || pages >= 200) {
      truncated = Boolean(next);
      break;
    }
    url = next;
    if (url) await sleep(200);
  }
  return { items, truncated };
}

async function fetchChildren(token, id) {
  const url = `${GRAPH_BASE}/${encodeURIComponent(id)}/children?fields=id,media_type,media_url,thumbnail_url&access_token=${encodeURIComponent(token)}`;
  const body = await apiGet(url);
  return body.data || [];
}

const CT_EXT = { "image/jpeg": ".jpg", "image/jpg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif" };

async function downloadImage(url, dest) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 30000);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const ct = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      const ext = CT_EXT[ct];
      if (!ext) throw new Error(`이미지가 아님 (${ct || "content-type 없음"})`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length) throw new Error("빈 파일");
      const file = dest + ext;
      if (!OPT_DRY) await writeAtomic(file, buf);
      return path.basename(file);
    } catch (err) {
      if (attempt === 2) throw new Error(redact(err.message || err));
    } finally {
      clearTimeout(timer);
    }
    await sleep(1000 * 2 ** attempt);
  }
  return null;
}

/** API 게시물의 사진 주소 목록 (동영상은 미리보기 이미지) */
async function apiImageUrls(token, item) {
  let nodes = [item];
  if (item.media_type === "CAROUSEL_ALBUM") {
    nodes = item.children?.data?.length ? item.children.data : await fetchChildren(token, item.id);
  }
  const urls = [];
  let hasVideo = false;
  for (const n of nodes) {
    if (n.media_type === "VIDEO") {
      hasVideo = true;
      if (n.thumbnail_url) urls.push(n.thumbnail_url);
    } else if (n.media_url) {
      urls.push(n.media_url);
    }
  }
  return { urls, hasVideo };
}

// --- 결과 기록 ---
async function writeLastSync(summary) {
  const payload = { timestamp: new Date().toISOString(), ...summary };
  if (!OPT_DRY) await writeAtomic(LAST_SYNC_FILE, JSON.stringify(payload, null, 2) + "\n");
  console.log("DONE:", JSON.stringify(payload));
  return payload;
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf-8"));
  } catch {
    return {};
  }
}

function uniqueLogNo(idx, sec, prefix = LOGNO_PREFIX) {
  let logNo = `${prefix}${sec}`;
  let n = 2;
  const used = new Set(idx.entries.map((e) => e.logNo));
  while (used.has(logNo) || fs.existsSync(path.join(POSTS_DIR, `${logNo}.md`))) logNo = `${prefix}${sec}-${n++}`;
  return logNo;
}

// --- API 동기화 ---
async function syncApi() {
  const token = loadToken();
  if (!token) throw new Error("토큰 없음: INSTAGRAM_ACCESS_TOKEN 또는 INSTAGRAM_ENV_FILE 을 지정하세요.");

  const stats = { mode: OPT_QUICK ? "quick" : "full", added: 0, updated: 0, pruned: 0, failed: 0, skipped: 0, total: 0, addedTitles: [], failedIds: [] };
  const { items, truncated } = await fetchMediaList(token, { quick: OPT_QUICK });
  stats.total = items.length;
  console.log(`Instagram 게시물 ${items.length}개 (${stats.mode}${truncated ? ", 목록 일부만" : ""})`);
  const idx = await loadExisting();
  const seenLogNos = new Set();

  for (const item of items) {
    const sec = parseApiTimestamp(item.timestamp);
    if (sec === null) {
      stats.failed++;
      stats.failedIds.push(item.id);
      continue;
    }
    const existing = findForApi(idx, sec, item.id);
    if (existing) seenLogNos.add(existing.logNo);
    if (existing && OPT_QUICK) continue;

    try {
      const caption = item.caption || "";
      if (existing) {
        // 사진은 다시 받지 않고 캡션·주소만 반영 (내보내기로 가져온 글에는 원문 주소가 붙는다)
        const images = await listImages(existing.logNo);
        const videos = await listVideos(existing.logNo);
        const { hasVideo } = item.media_type === "VIDEO" || item.media_type === "CAROUSEL_ALBUM"
          ? await apiImageUrls(token, item)
          : { hasVideo: false };
        const content = renderPost({
          logNo: existing.logNo,
          sec: existing.sec,
          caption,
          images,
          videos,
          hasVideo,
          permalink: safePermalink(item.permalink),
          instagramId: item.id,
          source: String(existing.source || "").startsWith("export") ? "export+api" : "api",
        });
        if (!existing.instagramId) {
          existing.instagramId = String(item.id);
          idx.byId.set(existing.instagramId, existing);
        }
        if (content !== existing.content) {
          if (!OPT_DRY) await writeAtomic(existing.file, content);
          existing.content = content;
          stats.updated++;
          console.log(`[update] ${existing.logNo}`);
        }
        continue;
      }

      const { urls, hasVideo } = await apiImageUrls(token, item);
      if (urls.length === 0) {
        stats.skipped++;
        continue;
      }
      const logNo = uniqueLogNo(idx, sec);
      const imgDir = path.join(MEDIA_IMAGES_DIR, logNo);
      const images = [];
      try {
        for (let i = 0; i < urls.length; i++) {
          images.push(await downloadImage(urls[i], path.join(imgDir, String(i + 1).padStart(3, "0"))));
        }
      } catch (err) {
        // 일부만 받은 사진은 지운다 (다음 실행에서 처음부터 다시 받음)
        if (!OPT_DRY) await fsp.rm(imgDir, { recursive: true, force: true });
        throw err;
      }
      const content = renderPost({ logNo, sec, caption, images, hasVideo, permalink: safePermalink(item.permalink), instagramId: item.id, source: "api" });
      const file = path.join(POSTS_DIR, `${logNo}.md`);
      if (!OPT_DRY) await writeAtomic(file, content);
      addEntry(idx, { logNo, sec, excerpt: makeExcerpt(caption), file, content, instagramId: String(item.id), source: "api" });
      seenLogNos.add(logNo);
      stats.added++;
      stats.addedTitles.push(makeTitle(caption, sec, "api"));
      console.log(`[add] ${logNo} (${images.length}장)`);
    } catch (err) {
      stats.failed++;
      stats.failedIds.push(item.id);
      console.warn(`[fail] ${item.id}: ${redact(err.message || err)}`);
    }
  }

  // 인스타그램에서 지운 게시물 정리: API 로 확인된 적 있는 글(instagramId 있음)만 대상
  if (OPT_PRUNE && !OPT_QUICK) {
    const prevTotal = Number(readState().apiTotal || 0);
    if (items.length === 0) {
      console.warn("[prune] 건너뜀: 목록이 비어 있음");
    } else if (truncated || stats.failed > 0) {
      console.warn(`[prune] 건너뜀: 목록이 완전하지 않음 (일부만 받음=${truncated}, 실패 ${stats.failed})`);
    } else if (prevTotal && items.length < prevTotal * 0.9) {
      console.warn(`[prune] 건너뜀: 목록이 10% 넘게 줄어듦 (${prevTotal} -> ${items.length})`);
    } else {
      for (const e of idx.entries) {
        if (!e.instagramId || seenLogNos.has(e.logNo)) continue;
        if (!OPT_DRY) {
          await fsp.rm(e.file, { force: true });
          await fsp.rm(path.join(MEDIA_IMAGES_DIR, e.logNo), { recursive: true, force: true });
        }
        stats.pruned++;
        console.log(`[prune] 삭제: ${e.logNo}`);
      }
    }
  }
  if (!OPT_QUICK && !OPT_DRY && stats.failed === 0 && !truncated) {
    await writeAtomic(STATE_FILE, JSON.stringify({ apiTotal: items.length, updatedAt: new Date().toISOString() }, null, 2) + "\n");
  }

  stats.changed = stats.added + stats.updated + stats.pruned > 0;
  stats.addedTitles = stats.addedTitles.slice(0, 10);
  return stats;
}

// --- 데이터 내보내기 가져오기 ---
/**
 * 동영상을 media/images/<logNo>/v001.mp4 … 로 복사하고 파일 이름 목록을 돌려준다.
 * 임시 이름으로 복사한 뒤 바꾸고, 중간에 실패하면 이번에 복사한 파일을 지운다(반쯤 복사된 파일이 남지 않게).
 */
async function copyVideos(logNo, files) {
  const names = files.map((f, i) => "v" + String(i + 1).padStart(3, "0") + path.extname(f).toLowerCase());
  if (OPT_DRY) return names;
  const dir = path.join(MEDIA_IMAGES_DIR, logNo);
  await fsp.mkdir(dir, { recursive: true });
  const done = [];
  try {
    for (let i = 0; i < files.length; i++) {
      const dest = path.join(dir, names[i]);
      const tmp = `${dest}.tmp-${process.pid}`;
      done.push(tmp, dest);
      await fsp.copyFile(files[i], tmp);
      await fsp.rename(tmp, dest);
    }
  } catch (err) {
    for (const f of done) await fsp.rm(f, { force: true });
    throw err;
  }
  return names;
}

async function findFiles(dir, re, out = [], depth = 0) {
  if (depth > 6) return out;
  for (const ent of await fsp.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) await findFiles(p, re, out, depth + 1);
    else if (re.test(ent.name)) out.push(p);
  }
  return out;
}

function exportPosts(json) {
  if (Array.isArray(json)) return json;
  if (json && typeof json === "object") {
    for (const v of Object.values(json)) if (Array.isArray(v)) return v;
  }
  return [];
}

/**
 * 내보내기 폴더에서 게시물을 읽어 같은 모양으로 맞춘다: [{ kind, posts: [{ sec, caption, media: [{ uri }], base }] }]
 *  계정 센터에서 두 서비스를 한 ZIP 으로 받은 경우 인스타그램 → 페이스북 순서로 둘 다 돌려준다(교차 게시 판정용).
 *  - 인스타그램: .../posts_N.json  [{ media: [{ uri, creation_timestamp, title }], title?, creation_timestamp? }]
 *  - 페이스북:   .../your_posts…_N.json  [{ timestamp, data: [{ post }], attachments: [{ data: [{ media: { uri, description } }] }] }]
 */
export async function readExportPosts(root) {
  // 릴스·IGTV 는 posts_N.json 에 없고 따로 들어 있다 (모양은 같음)
  const igFiles = (await findFiles(root, /^(?:posts_\d+|reels|igtv_videos)\.json$/)).sort();
  const fbFiles = (await findFiles(root, /^your_posts(?:_[a-z_]+)?_\d+\.json$/)).sort();
  const groups = [];
  if (igFiles.length) {
    const posts = [];
    for (const jf of igFiles) {
      for (const post of exportPosts(JSON.parse(await fsp.readFile(jf, "utf-8")))) {
        const media = Array.isArray(post.media) ? post.media : [];
        if (media.length === 0) continue;
        posts.push({
          sec: Number(post.creation_timestamp || media[0].creation_timestamp || 0),
          caption: fixMetaText(post.title || (media.length === 1 ? media[0].title : "") || ""),
          media,
          base: path.dirname(jf),
        });
      }
    }
    groups.push({ kind: "instagram", posts });
  }
  if (fbFiles.length) {
    const posts = [];
    for (const jf of fbFiles) {
      for (const post of exportPosts(JSON.parse(await fsp.readFile(jf, "utf-8")))) {
        const media = [];
        for (const att of Array.isArray(post.attachments) ? post.attachments : []) {
          for (const d of Array.isArray(att?.data) ? att.data : []) {
            if (d?.media?.uri) media.push(d.media);
          }
        }
        if (media.length === 0) continue; // 글만 있는 글·링크·체크인
        const text =
          (Array.isArray(post.data) ? post.data.find((d) => typeof d?.post === "string" && d.post.trim())?.post : "") ||
          media.find((m) => typeof m.description === "string" && m.description.trim())?.description ||
          "";
        posts.push({
          sec: Number(post.timestamp || media[0]?.creation_timestamp || 0),
          caption: fixMetaText(text),
          media,
          base: path.dirname(jf),
        });
      }
    }
    groups.push({ kind: "facebook", posts });
  }
  if (groups.length) return groups;
  const html = await findFiles(root, /^(?:your_)?posts.*\.html$/);
  throw new Error(
    html.length
      ? "HTML 형식 내보내기입니다. 'JSON' 형식으로 다시 내보내 주세요."
      : "게시물 파일(posts_N.json 또는 your_posts…_N.json)을 찾지 못했습니다 (게시물이 포함된 내보내기인지 확인하세요)."
  );
}

async function importExport(src) {
  let root = path.resolve(src);
  let tmp = null;
  if (!fs.existsSync(root)) throw new Error(`없음: ${root}`);
  try {
    if (fs.statSync(root).isFile()) {
      tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "ig-export-"));
      execFileSync("unzip", ["-q", root, "-d", tmp], { stdio: ["ignore", "ignore", "inherit"] });
      root = tmp;
    }
    root = fs.realpathSync(root);
    const groups = await readExportPosts(root);
    const kinds = groups.map((g) => g.kind);
    console.log(`내보내기 인식: ${kinds.map((k) => (k === "facebook" ? "페이스북" : "인스타그램")).join(" + ")}`);
    const stats = { mode: kinds.includes("facebook") ? (kinds.length > 1 ? "meta-export" : "facebook-export") : "export", added: 0, updated: 0, pruned: 0, failed: 0, skipped: 0, crosspost: 0, videos: 0, total: 0, addedTitles: [], failedIds: [] };
    const idx = await loadExisting();
    let isFb = false;

    for (const { kind, posts } of groups) {
      isFb = kind === "facebook";
      const source = isFb ? "facebook" : "export";
      const prefix = isFb ? FB_PREFIX : LOGNO_PREFIX;
      for (const { sec, caption, media, base } of posts) {
        stats.total++;
        if (!sec) {
          stats.failed++;
          continue;
        }
        // 미디어 파일 찾기 (uri 는 내보내기 최상위 기준 상대 경로. 압축 위치에 따라 json 폴더 기준일 수도 있어 둘 다 본다)
        const files = [];
        const videoFiles = [];
        let hasVideo = false;
        let hasImageUri = false;
        for (const m of media) {
          const uri = String(m.uri || "");
          const ext = path.extname(uri).toLowerCase();
          const isImage = IMAGE_EXTS.has(ext);
          const isVideo = VIDEO_EXTS.has(ext);
          if (isImage) hasImageUri = true;
          if (isVideo) hasVideo = true;
          if (!isImage && !isVideo) continue;
          const cands = [path.resolve(root, uri), path.resolve(base, uri)];
          // 심볼릭 링크로 내보내기 밖의 파일을 가리키지 못하게 실제 경로로 확인한다
          const found = cands
            .filter((c) => fs.existsSync(c))
            .map((c) => fs.realpathSync(c))
            .find((c) => c.startsWith(root + path.sep) && fs.statSync(c).isFile());
          if (found) (isVideo ? videoFiles : files).push(found);
        }
        const existing = findForExport(idx, sec, prefix);
        if (existing) {
          // 이미 있는 글(API 또는 이전 가져오기)은 동영상 안내("…에서 볼 수 있습니다")가 있는 글에만 덧붙인다.
          // 게시 시각(±2초)만으로 찾은 글이므로, 원래 동영상이 있던 글이라는 표시가 있어야 다른 글에 잘못 붙지 않는다.
          const re = /<div class="naver-fallback">동영상[^\n]*<\/div>/;
          if (videoFiles.length && re.test(existing.content) && !existing.content.includes("<video")) {
            const videos = await copyVideos(existing.logNo, videoFiles);
            const content = existing.content.replace(re, () => videosHtml(existing.logNo, videos));
            if (!OPT_DRY) await writeAtomic(existing.file, content);
            existing.content = content;
            stats.updated++;
            stats.videos += videos.length;
            console.log(`[video] ${existing.logNo} 동영상 ${videos.length}개 추가`);
            continue;
          }
          stats.skipped++;
          continue;
        }
        if (isFb && findCrosspost(idx, sec, caption)) {
          stats.skipped++;
          stats.crosspost++; // 인스타그램에서 같이 올린 글
          continue;
        }
        if (files.length === 0 && videoFiles.length === 0) {
          if (hasVideo && !hasImageUri) {
            stats.failed++;
            console.warn(`[fail] ${sec}: 동영상 파일을 찾지 못함`);
          } else {
            stats.failed++; // 사진 경로는 있는데 파일이 없음
            console.warn(`[fail] ${sec}: 사진 파일을 찾지 못함`);
          }
          continue;
        }
        const logNo = uniqueLogNo(idx, sec, prefix);
        const images = [];
        for (let i = 0; i < files.length; i++) {
          const name = String(i + 1).padStart(3, "0") + path.extname(files[i]).toLowerCase().replace(".jpeg", ".jpg");
          if (!OPT_DRY) {
            await fsp.mkdir(path.join(MEDIA_IMAGES_DIR, logNo), { recursive: true });
            await fsp.copyFile(files[i], path.join(MEDIA_IMAGES_DIR, logNo, name));
          }
          images.push(name);
        }
        const videos = await copyVideos(logNo, videoFiles);
        stats.videos += videos.length;
        const content = renderPost({ logNo, sec, caption, images, videos, hasVideo, permalink: null, instagramId: null, source });
        const file = path.join(POSTS_DIR, `${logNo}.md`);
        if (!OPT_DRY) await writeAtomic(file, content);
        addEntry(idx, { logNo, sec, excerpt: makeExcerpt(caption), file, content, instagramId: null, source });
        stats.added++;
        stats.addedTitles.push(makeTitle(caption, sec, source));
      }
    }
    console.log(
      `내보내기 게시물 ${stats.total}개: 추가 ${stats.added}, 동영상 덧붙임 ${stats.updated}, 건너뜀 ${stats.skipped}` +
        (kinds.includes("facebook") ? ` (인스타그램과 같은 글 ${stats.crosspost})` : "") +
        `, 실패 ${stats.failed}`
    );
    console.log(`동영상 파일 ${stats.videos}개 복사`);
    stats.changed = stats.added + stats.updated > 0;
    stats.addedTitles = stats.addedTitles.slice(0, 10);
    return stats;
  } finally {
    if (tmp) await fsp.rm(tmp, { recursive: true, force: true });
  }
}

// --- main ---
async function main() {
  await fsp.mkdir(POSTS_DIR, { recursive: true });
  await fsp.mkdir(MEDIA_IMAGES_DIR, { recursive: true });
  const stats = OPT_IMPORT ? await importExport(OPT_IMPORT) : await syncApi();
  await writeLastSync(stats);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(async (err) => {
    const message = redact(err?.message || err);
    console.error("ERROR:", message);
    try {
      await writeLastSync({ mode: OPT_IMPORT ? "export" : OPT_QUICK ? "quick" : "full", changed: false, error: message, added: 0, updated: 0, pruned: 0, failed: 0, total: 0 });
    } catch {
      /* 기록 실패는 무시 */
    }
    process.exit(1);
  });
}
