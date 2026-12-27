#!/usr/bin/env node
/**
 * Naver Blog (blog.naver.com/jochanyang) -> Astro static blog sync script
 *
 * Options:
 *   --limit N             Process at most N posts (from the list)
 *   --lognos id1,id2,...  Only process specific logNo values
 *   --force               Overwrite existing post .md files
 *   --retry-failed        Only retry logNos recorded in data/failed.json
 *   --concurrency N       Parallel post workers (default: 2)
 *   --delay MS            Delay between requests in ms (default: 250)
 *   --skip-list           Reuse existing data/post-list.json and src/data/categories.json
 *   --quick               Fast check: fetch page 1 + totalCount + categories only; full sync if changed
 *   --refresh-recent N    Force re-fetch the latest N posts and flag changed=true only if bytes differ
 *   --prune               Remove synced Naver posts (with naverUrl) no longer in public list (safety-guarded)
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import * as cheerio from "cheerio";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DATA_DIR = path.join(ROOT, "data");
const POSTS_DIR = path.join(ROOT, "src", "content", "posts");
const SRC_DATA_DIR = path.join(ROOT, "src", "data");
const MEDIA_IMAGES_DIR = path.join(ROOT, "media", "images");
const CATEGORIES_FILE = path.join(SRC_DATA_DIR, "categories.json");
const POST_LIST_FILE = path.join(DATA_DIR, "post-list.json");
const FAILED_FILE = path.join(DATA_DIR, "failed.json");
const LAST_SYNC_FILE = path.join(DATA_DIR, "last-sync.json");

const BLOG_ID = "jochanyang";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

// --- CLI args ---
const args = process.argv.slice(2);
function getFlag(name) {
  return args.includes(`--${name}`);
}
function getOpt(name, fallback = null) {
  const idx = args.indexOf(`--${name}`);
  if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
    return args[idx + 1];
  }
  return fallback;
}

const OPT_LIMIT = getOpt("limit") ? parseInt(getOpt("limit"), 10) : null;
const OPT_LOGNOS = getOpt("lognos")
  ? getOpt("lognos")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  : null;
const OPT_FORCE = getFlag("force");
const OPT_RETRY_FAILED = getFlag("retry-failed");
const OPT_SKIP_LIST = getFlag("skip-list");
const OPT_QUICK = getFlag("quick");
const OPT_PRUNE = getFlag("prune");
const OPT_REFRESH_RECENT = getOpt("refresh-recent") ? Math.max(0, parseInt(getOpt("refresh-recent"), 10) || 0) : 0;
const OPT_CONCURRENCY = Math.max(1, Math.min(4, parseInt(getOpt("concurrency", "2"), 10) || 2));
const OPT_DELAY = Math.max(50, parseInt(getOpt("delay", "250"), 10) || 250);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let consecutiveBlockErrors = 0;
let abortedDueToBlock = false;

function isCaptchaHtml(text) {
  if (!text) return false;
  const lower = text.toLowerCase();
  return (
    lower.includes("captcha") ||
    lower.includes("자동입력 방지") ||
    lower.includes("비정상적인 접근")
  );
}

async function fetchWithRetry(url, { referer = "https://m.blog.naver.com/jochanyang", retries = 3, binary = false, timeoutMs = 15000 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < retries; attempt++) {
    if (abortedDueToBlock) throw new Error("Aborted due to repeated block/CAPTCHA");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        headers: {
          "User-Agent": UA,
          Referer: referer,
          "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7",
        },
        signal: ctrl.signal,
        redirect: "follow",
      });
      clearTimeout(timer);

      if (res.status === 429 || res.status >= 500) {
        if (res.status === 429) {
          consecutiveBlockErrors++;
          if (consecutiveBlockErrors >= 6) {
            abortedDueToBlock = true;
            throw new Error(`HTTP 429 repeated (${consecutiveBlockErrors}x) at ${url}`);
          }
        }
        const wait = 1000 * Math.pow(2, attempt) + Math.floor(Math.random() * 400);
        await sleep(wait);
        lastErr = new Error(`HTTP ${res.status} for ${url}`);
        continue;
      }

      if (res.status === 403) {
        // Note: single image 403 shouldn't abort everything; track only page-level
        if (!binary) {
          consecutiveBlockErrors++;
          if (consecutiveBlockErrors >= 5) {
            abortedDueToBlock = true;
          }
        }
        throw new Error(`HTTP 403 for ${url}`);
      }

      if (!res.ok) {
        throw new Error(`HTTP ${res.status} for ${url}`);
      }

      if (!binary) {
        const text = await res.text();
        if (isCaptchaHtml(text) && text.length < 25000) {
          consecutiveBlockErrors++;
          if (consecutiveBlockErrors >= 1) {
            abortedDueToBlock = true;
            throw new Error(`CAPTCHA/block page detected at ${url}`);
          }
        }
        consecutiveBlockErrors = 0;
        return { text, contentType: res.headers.get("content-type") || "", finalUrl: res.url };
      }

      const buf = Buffer.from(await res.arrayBuffer());
      consecutiveBlockErrors = 0;
      return { buffer: buf, contentType: res.headers.get("content-type") || "", finalUrl: res.url };
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (abortedDueToBlock) throw err;
      if (err.message && (err.message.includes("HTTP 404") || err.message.includes("HTTP 403"))) {
        throw err;
      }
      if (attempt < retries - 1) {
        await sleep(800 * Math.pow(2, attempt));
      }
    }
  }
  throw lastErr || new Error(`Failed to fetch ${url}`);
}

function safeDecodeTitle(raw) {
  if (!raw) return "";
  try {
    return decodeURIComponent(raw.replace(/\+/g, " ")).trim();
  } catch {
    return raw.replace(/\+/g, " ").trim();
  }
}

function formatKstMinute(ms) {
  const kst = new Date(ms + 9 * 3600 * 1000);
  const y = kst.getUTCFullYear();
  const mo = String(kst.getUTCMonth() + 1).padStart(2, "0");
  const d = String(kst.getUTCDate()).padStart(2, "0");
  const hh = String(kst.getUTCHours()).padStart(2, "0");
  const mm = String(kst.getUTCMinutes()).padStart(2, "0");
  return `${y}-${mo}-${d}T${hh}:${mm}:00+09:00`;
}

function parseNaverDate(raw, fallbackRaw = "", epochMs = "") {
  const candidates = [raw, fallbackRaw].filter(Boolean);
  for (const s of candidates) {
    const m = s.match(/(\d{4})\.\s*(\d{1,2})\.\s*(\d{1,2})\.?(?:\s+(\d{1,2}):(\d{2}))?/);
    if (m) {
      const y = m[1];
      const mo = m[2].padStart(2, "0");
      const d = m[3].padStart(2, "0");
      const hh = (m[4] || "00").padStart(2, "0");
      const mm = (m[5] || "00").padStart(2, "0");
      return `${y}-${mo}-${d}T${hh}:${mm}:00+09:00`;
    }
  }
  if (epochMs && /^\d{10,13}$/.test(String(epochMs).trim())) {
    const n = Number(String(epochMs).trim());
    const ms = n < 1e12 ? n * 1000 : n;
    if (Number.isFinite(ms) && ms > 946684800000) {
      return formatKstMinute(ms);
    }
  }
  const nowMs = Date.now();
  for (const s of candidates) {
    if (/방금\s*전/.test(s)) return formatKstMinute(nowMs);
    const msSec = s.match(/(\d+)\s*초\s*전/);
    if (msSec) return formatKstMinute(nowMs - Number(msSec[1]) * 1000);
    const msMin = s.match(/(\d+)\s*분\s*전/);
    if (msMin) return formatKstMinute(nowMs - Number(msMin[1]) * 60000);
    const msHr = s.match(/(\d+)\s*시간\s*전/);
    if (msHr) return formatKstMinute(nowMs - Number(msHr[1]) * 3600000);
    if (/^어제/.test(s.trim())) return formatKstMinute(nowMs - 86400000);
  }
  return "1970-01-01T00:00:00+09:00";
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeHtmlAttr(str) {
  return escapeHtml(str).replace(/\r?\n/g, " ");
}

function makeCodeFence(code) {
  const matches = code.match(/`+/g);
  let maxLen = 2;
  if (matches) {
    for (const m of matches) {
      if (m.length > maxLen) maxLen = m.length;
    }
  }
  return "`".repeat(Math.max(3, maxLen + 1));
}

function isPstaticImageHost(host) {
  return /(^|\.)pstatic\.net$/i.test(host);
}

function isUiNoiseImage(url) {
  if (!url) return true;
  if (/^data:/i.test(url)) return true;
  if (/static\.naver\.net/i.test(url)) return true;
  if (/blogimgs\.pstatic\.net/i.test(url)) return true;
  if (/ssl\.pstatic\.net\/static/i.test(url)) return true;
  if (/favicon/i.test(url)) return true;
  if (/transparent\.gif|blank\.gif|spacer\.gif/i.test(url)) return true;
  return false;
}

function buildImageCandidates(rawUrl, isOldEditor = false) {
  let cleaned = String(rawUrl || "").trim();
  if (cleaned.startsWith("//")) cleaned = "https:" + cleaned;
  cleaned = cleaned.replace(/&amp;/g, "&");
  if (!/^https?:\/\//i.test(cleaned)) return [];

  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    return [];
  }

  const host = parsed.hostname.toLowerCase();
  if (
    isPstaticImageHost(host) &&
    (host.includes("mblogthumb-phinf") ||
      host.includes("postfiles") ||
      host.includes("blogfiles"))
  ) {
    const typeParam = parsed.searchParams.get("type") || "";
    const basePath = `${parsed.pathname}`;
    const candidates = [];

    const add = (h, t) => {
      const u = `https://${h}${basePath}${t ? `?type=${t}` : ""}`;
      if (!candidates.includes(u)) candidates.push(u);
    };

    const isThumbOrSmall =
      !typeParam ||
      typeParam.includes("blur") ||
      typeParam === "w210" ||
      typeParam === "w161" ||
      typeParam === "w80" ||
      typeParam === "s1" ||
      typeParam === "s2";

    if (host.includes("mblogthumb-phinf")) {
      if (isOldEditor && typeParam === "w210") {
        add(host, "w2");
        add(host, "w966");
        add(host, "w800");
        add("postfiles.pstatic.net", "w966");
      } else {
        add(host, "w966");
        add(host, "w2");
        add(host, "w800");
        add("postfiles.pstatic.net", "w966");
      }
      if (!isThumbOrSmall && typeParam) {
        add(host, typeParam);
      }
    } else {
      // postfiles / blogfiles
      add("mblogthumb-phinf.pstatic.net", "w966");
      add(host, "w966");
      add("mblogthumb-phinf.pstatic.net", "w800");
      add(host, "w2");
      if (!isThumbOrSmall && typeParam) {
        add(host, typeParam);
      }
    }
    return candidates;
  }

  return [cleaned];
}

function extFromContentType(ct, url) {
  const lower = (ct || "").toLowerCase();
  if (lower.includes("jpeg") || lower.includes("jpg")) return ".jpg";
  if (lower.includes("png")) return ".png";
  if (lower.includes("gif")) return ".gif";
  if (lower.includes("webp")) return ".webp";
  if (lower.includes("bmp")) return ".bmp";
  if (lower.includes("svg")) return ".svg";
  try {
    const ext = path.extname(new URL(url).pathname).toLowerCase();
    if ([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp"].includes(ext)) {
      return ext === ".jpeg" ? ".jpg" : ext;
    }
  } catch {}
  return ".jpg";
}

function findExistingImage(dir, stem) {
  if (!fs.existsSync(dir)) return null;
  for (const ext of [".jpg", ".png", ".gif", ".webp", ".bmp", ".svg"]) {
    const fp = path.join(dir, `${stem}${ext}`);
    try {
      const st = fs.statSync(fp);
      if (st.size > 0) return { filename: `${stem}${ext}`, size: st.size };
    } catch {}
  }
  return null;
}

async function downloadImage(logNo, rawUrl, index, { isOldEditor = false, urlCache = new Map() } = {}) {
  const cleaned = String(rawUrl || "").trim().replace(/&amp;/g, "&");
  if (!cleaned || isUiNoiseImage(cleaned)) return null;
  if (urlCache.has(cleaned)) return urlCache.get(cleaned);

  const dir = path.join(MEDIA_IMAGES_DIR, String(logNo));
  const stem = String(index).padStart(3, "0");

  if (!OPT_FORCE) {
    const existing = findExistingImage(dir, stem);
    if (existing) {
      const localPath = `/images/${logNo}/${existing.filename}`;
      urlCache.set(cleaned, localPath);
      return localPath;
    }
  }

  const candidates = buildImageCandidates(cleaned, isOldEditor);
  if (candidates.length === 0) return null;

  let isPstatic = false;
  try {
    isPstatic = isPstaticImageHost(new URL(cleaned.startsWith("//") ? "https:" + cleaned : cleaned).hostname);
  } catch {}

  let best = null;
  for (const cand of candidates) {
    try {
      const { buffer, contentType } = await fetchWithRetry(cand, {
        referer: "https://m.blog.naver.com/",
        retries: 2,
        binary: true,
        timeoutMs: 12000,
      });
      if (!contentType.toLowerCase().startsWith("image/") || buffer.length === 0) {
        continue;
      }
      // If pstatic returns tiny placeholder (< 4500 bytes), keep as fallback and try next candidate
      if (isPstatic && buffer.length < 4500) {
        if (!best || buffer.length > best.buffer.length) {
          best = { buffer, contentType, url: cand };
        }
        continue;
      }
      best = { buffer, contentType, url: cand };
      break;
    } catch {
      // try next candidate
    }
  }

  if (!best) return null;

  await fsp.mkdir(dir, { recursive: true });
  const ext = extFromContentType(best.contentType, best.url);
  const filename = `${stem}${ext}`;
  const outPath = path.join(dir, filename);
  await fsp.writeFile(outPath, best.buffer);

  const localPath = `/images/${logNo}/${filename}`;
  urlCache.set(cleaned, localPath);
  return localPath;
}

/** se-video 모듈의 data-module JSON 에서 네이버 동영상 vid·inkey 를 꺼낸다 */
function extractNaverVideoKey($comp) {
  const raw = $comp.find("[data-module]").addBack("[data-module]").first().attr("data-module");
  if (!raw) return null;
  try {
    const d = JSON.parse(raw)?.data || {};
    if (d.vid && d.inkey) return { vid: String(d.vid), inkey: String(d.inkey) };
  } catch {}
  return null;
}

/**
 * 네이버 동영상을 media/images/<logNo>/vNNN.mp4 로 받는다 (가장 큰 화질 mp4).
 * 이미 받은 파일이 있으면 다시 받지 않는다(--force 제외). 실패하면 null.
 */
async function downloadNaverVideo(logNo, { vid, inkey }, index) {
  const dir = path.join(MEDIA_IMAGES_DIR, String(logNo));
  const filename = `v${String(index).padStart(3, "0")}.mp4`;
  const outPath = path.join(dir, filename);
  const localPath = `/images/${logNo}/${filename}`;
  if (!OPT_FORCE) {
    try {
      if (fs.statSync(outPath).size > 0) return localPath;
    } catch {}
  }
  const tmp = `${outPath}.part`;
  try {
    const apiUrl = `https://apis.naver.com/rmcnmv/rmcnmv/vod/play/v2.0/${encodeURIComponent(vid)}?key=${encodeURIComponent(inkey)}`;
    // binary: true — 영상 하나의 403·오류가 글 페이지 차단 판정(abortedDueToBlock)에 섞이지 않게 한다
    const { buffer: apiBuf } = await fetchWithRetry(apiUrl, { referer: "https://blog.naver.com/", retries: 2, binary: true });
    const list = (JSON.parse(apiBuf.toString("utf-8"))?.videos?.list || []).filter((v) => /^https:\/\//.test(v?.source || ""));
    if (list.length === 0) return null;
    list.sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0));

    // 큰 파일이라 메모리에 다 올리지 않고 바로 파일로 쓴다
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 300000);
    try {
      const res = await fetch(list[0].source, {
        headers: { "User-Agent": UA, Referer: "https://blog.naver.com/" },
        signal: ctrl.signal,
        redirect: "follow",
      });
      const ct = (res.headers.get("content-type") || "").toLowerCase();
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      if (!/^(video\/|application\/octet-stream)/.test(ct)) throw new Error(`unexpected content-type ${ct}`);
      await fsp.mkdir(dir, { recursive: true });
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
    } finally {
      clearTimeout(timer);
    }
    if (fs.statSync(tmp).size === 0) throw new Error("empty file");
    await fsp.rename(tmp, outPath);
    return localPath;
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    console.warn(`  video ${logNo}/${filename} failed: ${err.message}`);
    return null;
  }
}

function extractYoutubeId(url) {
  if (!url) return null;
  const m = String(url).match(
    /(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/
  );
  return m ? m[1] : null;
}

function parseLinkData($el) {
  const raw = $el.attr("data-linkdata");
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractBestImageUrl($img) {
  const ld = parseLinkData($img.closest("a[data-linkdata]"));
  if (ld && ld.src) return ld.src;
  const largeSrc = $img.attr("largeSrc") || $img.attr("largesrc") || "";
  if (largeSrc) {
    const m = largeSrc.match(/https?:\/\/[^'"\s)]+/i);
    if (m) return m[0];
  }
  return (
    $img.attr("data-lazy-src") ||
    $img.attr("data-src") ||
    $img.attr("src") ||
    ""
  );
}

// --- SmartEditor ONE inline HTML -> Markdown ---
function inlineToMarkdown($, el) {
  let out = "";
  const contents = $(el).contents();
  contents.each((_, node) => {
    if (node.type === "text") {
      out += node.data.replace(/\u200B/g, "");
      return;
    }
    if (node.type !== "tag") return;
    const tag = node.tagName.toLowerCase();
    const $n = $(node);

    if (tag === "br") {
      out += "  \n";
      return;
    }

    const inner = inlineToMarkdown($, node);
    if (tag === "strong" || tag === "b") {
      const trimmed = inner.trim();
      out += trimmed ? `**${trimmed}**` : inner;
    } else if (tag === "em" || tag === "i") {
      const trimmed = inner.trim();
      out += trimmed ? `*${trimmed}*` : inner;
    } else if (tag === "del" || tag === "s" || tag === "strike") {
      const trimmed = inner.trim();
      out += trimmed ? `~~${trimmed}~~` : inner;
    } else if (tag === "code") {
      out += `\`${inner.replace(/`/g, "\\`")}\``;
    } else if (tag === "a") {
      const href = ($n.attr("href") || "").trim();
      const text = inner.trim();
      if (href && /^https?:\/\//i.test(href)) {
        out += text && text !== href ? `[${text}](${href})` : `<${href}>`;
      } else {
        out += inner;
      }
    } else if (tag === "span") {
      const cls = $n.attr("class") || "";
      const style = $n.attr("style") || "";
      if (/font-weight\s*:\s*(bold|[6-9]00)/i.test(style) && inner.trim()) {
        out += `**${inner.trim()}**`;
      } else if (/text-decoration\s*:\s*line-through/i.test(style) && inner.trim()) {
        out += `~~${inner.trim()}~~`;
      } else if (cls.includes("se-fs-fs") || true) {
        out += inner;
      }
    } else {
      out += inner;
    }
  });
  return out;
}

function sanitizeTable($, $table) {
  const $clone = $table.clone();
  $clone.removeAttr("class style width height border cellpadding cellspacing align");
  $clone.find("*").each((_, el) => {
    const $el = $(el);
    const tag = el.tagName.toLowerCase();
    if (tag === "script" || tag === "style" || tag === "colgroup" || tag === "col") {
      $el.remove();
      return;
    }
    const keep = {};
    for (const attr of ["colspan", "rowspan", "href", "target"]) {
      const val = $el.attr(attr);
      if (val !== undefined) keep[attr] = val;
    }
    Object.keys(el.attribs || {}).forEach((a) => $el.removeAttr(a));
    Object.entries(keep).forEach(([k, v]) => $el.attr(k, v));
    if (tag === "a") {
      const href = $el.attr("href") || "";
      if (!/^https?:\/\//i.test(href)) {
        $el.removeAttr("href");
      } else {
        $el.attr("target", "_blank");
        $el.attr("rel", "noopener noreferrer");
      }
    }
  });
  return $.html($clone).replace(/\n{2,}/g, "\n");
}

function extractInlineText($, $container) {
  return $container
    .text()
    .replace(/\u200B/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function dedentCode(raw) {
  let text = String(raw || "")
    .replace(/\u200B/g, "")
    .replace(/\r\n/g, "\n");
  // Trim leading and trailing blank lines
  const lines = text.split("\n");
  while (lines.length && lines[0].trim() === "") lines.shift();
  while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
  if (!lines.length) return "";
  let minIndent = Infinity;
  for (const line of lines) {
    if (line.trim() === "") continue;
    const m = line.match(/^[ \t]+/);
    const indent = m ? m[0].length : 0;
    if (indent < minIndent) minIndent = indent;
  }
  if (minIndent > 0 && minIndent < Infinity) {
    return lines.map((l) => (l.length >= minIndent ? l.slice(minIndent) : l.trimStart())).join("\n");
  }
  return lines.join("\n");
}

async function parseSmartEditorOne($, logNo, naverUrl) {
  const parts = [];
  const state = { imgIdx: 0, videoIdx: 0, thumbnail: null, imgCount: 0, imgFailed: 0, urlCache: new Map() };
  const components = $(".se-main-container .se-component").toArray();

  for (const comp of components) {
    const $comp = $(comp);
    const cls = $comp.attr("class") || "";

    // Skip document title component (rendered by layout)
    if (cls.includes("se-documentTitle")) continue;

    // 1. Code block
    if (cls.includes("se-code")) {
      const codeViewEl = $comp.find(".__se_code_view").first();
      const codeEl = codeViewEl.length ? codeViewEl : $comp.find(".se-code-source").first();
      const rawCode = dedentCode(codeEl.length ? codeEl.text() : $comp.text());
      if (rawCode.trim()) {
        const langMatch = (codeViewEl.attr("class") || "").match(/\blanguage-([A-Za-z0-9_+-]+)\b/);
        const lang = langMatch && langMatch[1] !== "plain" ? langMatch[1] : "";
        const fence = makeCodeFence(rawCode);
        parts.push(`${fence}${lang}\n${rawCode}\n${fence}`);
      }
      continue;
    }

    // 2. Text
    if (cls.includes("se-text")) {
      const blocks = [];
      $comp.find(".se-module-text").each((_, mod) => {
        const $mod = $(mod);
        $mod.children().each((__, child) => {
          const tag = child.tagName?.toLowerCase();
          if (tag === "ul" || tag === "ol") {
            const items = [];
            $(child)
              .find("> li")
              .each((i, li) => {
                const txt = inlineToMarkdown($, li).trim();
                if (txt) {
                  items.push(tag === "ol" ? `${i + 1}. ${txt}` : `- ${txt}`);
                }
              });
            if (items.length) blocks.push(items.join("\n"));
          } else {
            const txt = inlineToMarkdown($, child).replace(/\n[ \t]+/g, "\n").trim();
            if (txt) blocks.push(txt);
          }
        });
      });
      if (blocks.length) parts.push(blocks.join("\n\n"));
      continue;
    }

    // 3. Images (single, group, strip)
    if (cls.includes("se-image") || cls.includes("se-imageGroup") || cls.includes("se-imageStrip")) {
      const imgs = $comp.find("img").toArray();
      const caption = extractInlineText($, $comp.find(".se-caption").first());
      const figImgs = [];

      for (const img of imgs) {
        const $img = $(img);
        const rawUrl = extractBestImageUrl($img);
        if (!rawUrl || isUiNoiseImage(rawUrl)) continue;
        state.imgIdx++;
        const localPath = await downloadImage(logNo, rawUrl, state.imgIdx, {
          isOldEditor: false,
          urlCache: state.urlCache,
        });
        if (localPath) {
          state.imgCount++;
          if (!state.thumbnail) state.thumbnail = localPath;
          const alt = ($img.attr("alt") || caption || "").trim();
          figImgs.push(
            `<img src="${escapeHtmlAttr(localPath)}" alt="${escapeHtmlAttr(alt)}" loading="lazy" decoding="async" />`
          );
        } else {
          state.imgFailed++;
        }
      }

      if (figImgs.length === 1) {
        const capHtml = caption ? `<figcaption>${escapeHtml(caption)}</figcaption>` : "";
        parts.push(`<figure class="post-figure">${figImgs[0]}${capHtml}</figure>`);
      } else if (figImgs.length > 1) {
        const capHtml = caption ? `<figcaption>${escapeHtml(caption)}</figcaption>` : "";
        parts.push(
          `<figure class="post-figure post-gallery">${figImgs.join("")}${capHtml}</figure>`
        );
      }
      continue;
    }

    // 4. Quotation
    if (cls.includes("se-quotation")) {
      const quoteLines = [];
      $comp.find(".se-quote .se-text-paragraph").each((_, p) => {
        const t = inlineToMarkdown($, p).trim();
        if (t) quoteLines.push(t);
      });
      const cite = extractInlineText($, $comp.find(".se-cite").first());
      if (quoteLines.length) {
        const bq = quoteLines.map((l) => `> ${l}`).join("\n");
        parts.push(cite ? `${bq}\n>\n> — ${cite}` : bq);
      }
      continue;
    }

    // 5. Table
    if (cls.includes("se-table")) {
      const $tbl = $comp.find("table").first();
      if ($tbl.length) {
        const cleanTable = sanitizeTable($, $tbl);
        parts.push(`<div class="table-wrap">${cleanTable}</div>`);
      }
      continue;
    }

    // 6. OG Link card
    if (cls.includes("se-oglink")) {
      const $a = $comp.find("a.se-oglink-info, a.se-oglink-thumbnail, a[href]").first();
      const href = ($a.attr("href") || "").trim();
      const title = extractInlineText($, $comp.find(".se-oglink-title").first());
      const summary = extractInlineText($, $comp.find(".se-oglink-summary").first());
      const domain = extractInlineText($, $comp.find(".se-oglink-url").first());
      if (href && /^https?:\/\//i.test(href)) {
        parts.push(
          `<a class="og-card" href="${escapeHtmlAttr(href)}" target="_blank" rel="noopener noreferrer">` +
            `<span class="og-card-title">${escapeHtml(title || href)}</span>` +
            (summary ? `<span class="og-card-desc">${escapeHtml(summary)}</span>` : "") +
            `<span class="og-card-url">${escapeHtml(domain || href)}</span>` +
          `</a>`
        );
      }
      continue;
    }

    // 7. Horizontal line
    if (cls.includes("se-horizontalLine")) {
      parts.push("---");
      continue;
    }

    // 8. Video / oembed / placesMap / file
    if (
      cls.includes("se-video") ||
      cls.includes("se-oembed") ||
      cls.includes("se-placesMap") ||
      cls.includes("se-file")
    ) {
      const iframeSrc = $comp.find("iframe").attr("src") || "";
      const ytId = extractYoutubeId(iframeSrc) || extractYoutubeId($comp.html() || "");
      if (ytId) {
        parts.push(
          `<div class="embed-wrap"><iframe src="https://www.youtube-nocookie.com/embed/${ytId}" title="YouTube video" loading="lazy" allowfullscreen></iframe></div>`
        );
        continue;
      }
      const nvKey = cls.includes("se-video") ? extractNaverVideoKey($comp) : null;
      const nvSrc = nvKey ? await downloadNaverVideo(logNo, nvKey, ++state.videoIdx) : null;
      if (nvSrc) {
        parts.push(
          `<p><video class="naver-video" controls preload="metadata" playsinline><source src="${escapeHtmlAttr(`${nvSrc}#t=0.1`)}" type="video/mp4"></video></p>`
        );
      } else {
        let label = "첨부 콘텐츠";
        if (cls.includes("se-video")) label = "동영상";
        else if (cls.includes("se-placesMap")) {
          const name = extractInlineText($, $comp.find(".se-map-title").first());
          label = name ? `지도: ${name}` : "지도";
        } else if (cls.includes("se-file")) {
          const fname = extractInlineText($, $comp.find(".se-file-name").first());
          label = fname ? `첨부파일: ${fname}` : "첨부파일";
        }
        parts.push(
          `<div class="naver-fallback">${escapeHtml(label)} · <a href="${escapeHtmlAttr(naverUrl)}" target="_blank" rel="noopener noreferrer">네이버 원문에서 확인하기 ↗</a></div>`
        );
      }
      continue;
    }

    // 9. Sticker - skip gracefully
    if (cls.includes("se-sticker")) continue;

    // 10. Generic fallback text
    const fallbackText = extractInlineText($, $comp);
    if (fallbackText) {
      parts.push(fallbackText);
    }
  }

  return {
    editor: "se-one",
    body: parts.join("\n\n").trim(),
    thumbnail: state.thumbnail,
    imgCount: state.imgCount,
    imgFailed: state.imgFailed,
  };
}

// --- Legacy Editor (#viewTypeSelector) -> Safe Sanitized HTML ---
async function parseLegacyEditor($, logNo, naverUrl) {
  const $root = $("#viewTypeSelector").first().clone();
  if (!$root.length) {
    return { editor: "legacy", body: "", thumbnail: null, imgCount: 0, imgFailed: 0 };
  }

  // Remove dangerous/noisy tags
  $root.find("script, style, object, embed, form, input, button, textarea, select, link, meta").remove();

  // Keep only YouTube iframes; replace others with link notice
  $root.find("iframe").each((_, el) => {
    const $el = $(el);
    const src = $el.attr("src") || "";
    const ytId = extractYoutubeId(src);
    if (ytId) {
      $el.replaceWith(
        `<div class="embed-wrap"><iframe src="https://www.youtube-nocookie.com/embed/${ytId}" title="YouTube video" loading="lazy" allowfullscreen></iframe></div>`
      );
    } else {
      $el.replaceWith(
        `<div class="naver-fallback">임베드 콘텐츠 · <a href="${escapeHtmlAttr(naverUrl)}" target="_blank" rel="noopener noreferrer">네이버 원문에서 확인하기 ↗</a></div>`
      );
    }
  });

  // 모바일 페이지는 옛 에디터 사진을 <img> 대신 <span class="_img" thumburl="..."> 로 내려준다
  // (PC 페이지에는 <img>). <img> 로 바꿔 두지 않으면 사진이 통째로 빠진다
  $root.find("[thumburl]").each((_, el) => {
    const $el = $(el);
    const url = ($el.attr("thumburl") || "").trim();
    if (!url || el.tagName?.toLowerCase() === "img") return;
    $el.replaceWith($("<img>").attr("src", url).attr("alt", ""));
  });

  const state = { imgIdx: 0, thumbnail: null, imgCount: 0, imgFailed: 0, urlCache: new Map() };

  // Download & rewrite images sequentially
  const imgs = $root.find("img").toArray();
  for (const img of imgs) {
    const $img = $(img);
    const rawUrl = extractBestImageUrl($img);
    if (!rawUrl || isUiNoiseImage(rawUrl)) {
      $img.remove();
      continue;
    }
    state.imgIdx++;
    const localPath = await downloadImage(logNo, rawUrl, state.imgIdx, {
      isOldEditor: true,
      urlCache: state.urlCache,
    });
    if (localPath) {
      state.imgCount++;
      if (!state.thumbnail) state.thumbnail = localPath;
      const alt = ($img.attr("alt") || "").trim();
      // Replace all attrs with clean safe ones
      Object.keys(img.attribs || {}).forEach((a) => $img.removeAttr(a));
      $img.attr("src", localPath);
      $img.attr("alt", alt);
      $img.attr("loading", "lazy");
      $img.attr("decoding", "async");
    } else {
      state.imgFailed++;
      $img.remove();
    }
  }

  // Strip unsafe/noisy attributes from all elements
  $root.find("*").each((_, el) => {
    const tag = el.tagName?.toLowerCase();
    const $el = $(el);
    if (tag === "img" || (tag === "iframe" && ($el.attr("src") || "").includes("youtube-nocookie.com"))) {
      return;
    }
    if ($el.hasClass("embed-wrap") || $el.hasClass("naver-fallback")) {
      return;
    }
    const attribs = Object.keys(el.attribs || {});
    for (const a of attribs) {
      const lower = a.toLowerCase();
      if (tag === "a" && (lower === "href" || lower === "target")) {
        continue;
      }
      if ((tag === "td" || tag === "th") && (lower === "colspan" || lower === "rowspan")) {
        continue;
      }
      $el.removeAttr(a);
    }
    if (tag === "a") {
      const href = ($el.attr("href") || "").trim();
      if (!/^https?:\/\//i.test(href)) {
        $el.removeAttr("href");
      } else {
        $el.attr("target", "_blank");
        $el.attr("rel", "noopener noreferrer");
      }
    }
  });

  // Clean up redundant empty whitespace/comments
  let html = $root.html() || "";
  html = html.replace(/<!--[\s\S]*?-->/g, "");
  html = html.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();

  // Remove empty wrapper-only posts check
  return {
    editor: "legacy",
    body: html,
    thumbnail: state.thumbnail,
    imgCount: state.imgCount,
    imgFailed: state.imgFailed,
  };
}

function makeExcerpt(body, ogDesc) {
  let plain = String(body || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/[#>*_`~\[\]()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain && ogDesc) {
    plain = ogDesc.replace(/\s+/g, " ").trim();
  }
  if (plain.length > 160) {
    return plain.slice(0, 157).trim() + "...";
  }
  return plain;
}

function extractTags($, rawHtml = "") {
  const seen = new Set();
  const tags = [];
  const addTag = (raw) => {
    const cleaned = String(raw || "")
      .replace(/^#+/, "")
      .replace(/\u200B/g, "")
      .trim();
    if (!cleaned || cleaned.length > 40) return;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      tags.push(cleaned);
    }
  };

  // Primary: embedded gsTagName variable in Naver mobile HTML
  if (rawHtml) {
    const m = rawHtml.match(/\bgsTagName\s*=\s*"((?:\\.|[^"\\])*)"/);
    if (m && m[1]) {
      let decoded = m[1];
      try {
        decoded = JSON.parse(`"${m[1]}"`);
      } catch {}
      for (const t of decoded.split(",")) {
        addTag(t);
      }
    }
  }

  $(
    ".post_tag .ell, .tag_list .ell, .post_tag a, .tag_list a, a[href*='tagName='], .se-hashtag"
  ).each((_, el) => {
    addTag($(el).text());
  });

  return tags;
}

function formatFrontmatter(meta) {
  const lines = [
    "---",
    `title: ${JSON.stringify(meta.title)}`,
    `logNo: ${JSON.stringify(String(meta.logNo))}`,
    `date: ${JSON.stringify(meta.date)}`,
    `categoryNo: ${JSON.stringify(String(meta.categoryNo || ""))}`,
    `categoryName: ${JSON.stringify(meta.categoryName || "")}`,
    `parentCategoryNo: ${JSON.stringify(String(meta.parentCategoryNo || ""))}`,
    `parentCategoryName: ${JSON.stringify(meta.parentCategoryName || "")}`,
    `tags: ${JSON.stringify(meta.tags || [])}`,
    `excerpt: ${JSON.stringify(meta.excerpt || "")}`,
    `thumbnail: ${meta.thumbnail ? JSON.stringify(meta.thumbnail) : "null"}`,
    `editor: ${JSON.stringify(meta.editor)}`,
    `naverUrl: ${JSON.stringify(meta.naverUrl)}`,
    "---",
  ];
  return lines.join("\n");
}

async function fetchCategories() {
  const url = `https://m.blog.naver.com/api/blogs/${BLOG_ID}/category-list`;
  const { text } = await fetchWithRetry(url);
  const data = JSON.parse(text);
  const raw = data?.result?.mylogCategoryList || [];
  const categories = [];
  let order = 0;
  for (const c of raw) {
    if (c.divisionLine) continue;
    categories.push({
      categoryNo: String(c.categoryNo),
      parentCategoryNo: c.parentCategoryNo ? String(c.parentCategoryNo) : "",
      categoryName: c.categoryName,
      postCnt: Number(c.postCnt || 0),
      order: order++,
    });
  }
  await fsp.mkdir(SRC_DATA_DIR, { recursive: true });
  await fsp.writeFile(CATEGORIES_FILE, JSON.stringify(categories, null, 2) + "\n", "utf-8");
  return categories;
}

async function fetchPostListPage(page = 1, countPerPage = 30) {
  const url = `https://blog.naver.com/PostTitleListAsync.naver?blogId=${BLOG_ID}&viewdate=&currentPage=${page}&categoryNo=0&parentCategoryNo=0&countPerPage=${countPerPage}`;
  const { text } = await fetchWithRetry(url, { referer: `https://blog.naver.com/${BLOG_ID}` });
  const sanitized = text.replace(/\\'/g, "'");
  const data = JSON.parse(sanitized);
  const totalCount = Number(data.totalCount || 0);
  const list = (data.postList || []).map((p) => ({
    logNo: String(p.logNo),
    title: safeDecodeTitle(p.title),
    categoryNo: String(p.categoryNo || ""),
    parentCategoryNo: String(p.parentCategoryNo || ""),
    addDate: p.addDate || "",
    commentCount: Number(p.commentCount || 0),
  }));
  return { totalCount, list };
}

async function fetchPostList() {
  const countPerPage = 30;
  const all = [];
  let totalCount = null;
  let page = 1;

  while (true) {
    const { totalCount: tc, list } = await fetchPostListPage(page, countPerPage);

    if (totalCount === null) {
      totalCount = tc;
      console.log(`Total public posts reported by Naver: ${totalCount}`);
    }

    if (list.length === 0) break;
    all.push(...list);

    const totalPages = Math.ceil(totalCount / countPerPage);
    if (page % 10 === 0 || page === totalPages) {
      console.log(`Fetched post list page ${page}/${totalPages} (${all.length} collected)`);
    }
    if (page >= totalPages) break;
    page++;
    await sleep(150);
  }

  // Deduplicate by logNo keeping order
  const seen = new Set();
  const dedup = [];
  for (const item of all) {
    if (!seen.has(item.logNo)) {
      seen.add(item.logNo);
      dedup.push(item);
    }
  }

  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.writeFile(
    POST_LIST_FILE,
    JSON.stringify({ totalCount, fetchedAt: new Date().toISOString(), posts: dedup }, null, 2) + "\n",
    "utf-8"
  );
  return dedup;
}

async function writeLastSync(summary) {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  const payload = { timestamp: new Date().toISOString(), ...summary };
  await fsp.writeFile(LAST_SYNC_FILE, JSON.stringify(payload, null, 2) + "\n", "utf-8");
  return payload;
}

async function pruneMissingPosts(postList, prevTotalCount) {
  const liveSet = new Set(postList.map((p) => p.logNo));
  // Safety guards: refuse to prune if list looks suspiciously truncated
  if (postList.length < 100) {
    console.warn(`[prune] Skipped: list too small (${postList.length})`);
    return 0;
  }
  if (prevTotalCount > 0 && postList.length < prevTotalCount * 0.9) {
    console.warn(`[prune] Skipped: list dropped >10% (${prevTotalCount} -> ${postList.length})`);
    return 0;
  }

  let pruned = 0;
  const files = (await fsp.readdir(POSTS_DIR)).filter((f) => f.endsWith(".md"));
  for (const f of files) {
    const logNo = f.replace(/\.md$/, "");
    if (liveSet.has(logNo)) continue;
    const fp = path.join(POSTS_DIR, f);
    const content = await fsp.readFile(fp, "utf-8");
    // Only remove posts mirrored from Naver (keep locally authored markdown posts)
    if (!/^naverUrl:\s*"https:\/\/blog\.naver\.com\//m.test(content)) continue;
    await fsp.unlink(fp);
    pruned++;
    console.log(`[prune] Removed post no longer in public list: ${logNo}`);
  }
  return pruned;
}

async function processPost(item, catMap, { forceOverwrite = OPT_FORCE } = {}) {
  const logNo = item.logNo;
  const outPath = path.join(POSTS_DIR, `${logNo}.md`);
  const existed = fs.existsSync(outPath);
  if (!forceOverwrite && existed) {
    return { status: "skipped", logNo };
  }

  const prevContent = existed ? await fsp.readFile(outPath, "utf-8") : null;

  const naverUrl = `https://blog.naver.com/${BLOG_ID}/${logNo}`;
  const mobileUrl = `https://m.blog.naver.com/${BLOG_ID}/${logNo}`;
  const { text: html } = await fetchWithRetry(mobileUrl);
  const $ = cheerio.load(html);

  const ogTitle = $('meta[property="og:title"]').attr("content") || "";
  const ogDesc = $('meta[property="og:description"]').attr("content") || "";
  const title = item.title || ogTitle.trim() || `Post ${logNo}`;

  const rawDate =
    $("p.blog_date .txt").first().text().trim() ||
    $("p.se_date").first().text().trim() ||
    "";
  const epochAttr = $("[addDate], [adddate]").first().attr("addDate") ||
    $("[addDate], [adddate]").first().attr("adddate") || "";
  const epochMatch = epochAttr || (html.match(/\baddDate=["'](\d{10,13})["']/i) || [])[1] || "";
  const date = parseNaverDate(rawDate, item.addDate, epochMatch);

  const tags = extractTags($, html);

  const catInfo = catMap.get(item.categoryNo);
  const parentNo = catInfo?.parentCategoryNo || (item.parentCategoryNo !== item.categoryNo ? item.parentCategoryNo : "");
  const parentInfo = parentNo ? catMap.get(parentNo) : null;

  let parsed;
  if ($(".se-main-container").length > 0) {
    parsed = await parseSmartEditorOne($, logNo, naverUrl);
  } else if ($("#viewTypeSelector").length > 0) {
    parsed = await parseLegacyEditor($, logNo, naverUrl);
  } else {
    throw new Error("Unknown editor DOM (neither .se-main-container nor #viewTypeSelector)");
  }

  const excerpt = makeExcerpt(parsed.body, ogDesc);

  const frontmatter = formatFrontmatter({
    title,
    logNo,
    date,
    categoryNo: item.categoryNo,
    categoryName: catInfo?.categoryName || "",
    parentCategoryNo: parentNo || "",
    parentCategoryName: parentInfo?.categoryName || "",
    tags,
    excerpt,
    thumbnail: parsed.thumbnail,
    editor: parsed.editor,
    naverUrl,
  });

  const md = `${frontmatter}\n\n${parsed.body}\n`;
  let status = "added";
  if (existed) {
    if (prevContent === md) {
      status = "unchanged";
    } else {
      await fsp.writeFile(outPath, md, "utf-8");
      status = "updated";
    }
  } else {
    await fsp.mkdir(POSTS_DIR, { recursive: true });
    await fsp.writeFile(outPath, md, "utf-8");
    status = "added";
  }

  return {
    status,
    logNo,
    title,
    editor: parsed.editor,
    imgCount: parsed.imgCount,
    imgFailed: parsed.imgFailed,
    bodyLen: parsed.body.length,
  };
}

async function main() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.mkdir(POSTS_DIR, { recursive: true });
  await fsp.mkdir(SRC_DATA_DIR, { recursive: true });
  await fsp.mkdir(MEDIA_IMAGES_DIR, { recursive: true });

  const prevListMeta = fs.existsSync(POST_LIST_FILE)
    ? JSON.parse(await fsp.readFile(POST_LIST_FILE, "utf-8"))
    : { totalCount: 0, posts: [] };
  const prevTotalCount = Number(prevListMeta.totalCount || prevListMeta.posts?.length || 0);
  const prevPosts = prevListMeta.posts || [];

  let categories;
  if (OPT_SKIP_LIST && fs.existsSync(CATEGORIES_FILE)) {
    categories = JSON.parse(await fsp.readFile(CATEGORIES_FILE, "utf-8"));
    console.log(`Loaded ${categories.length} cached categories`);
  } else {
    categories = await fetchCategories();
    console.log(`Saved ${categories.length} categories to src/data/categories.json`);
  }
  const catMap = new Map(categories.map((c) => [c.categoryNo, c]));

  let postList;
  let fullListFetched = false;
  let shouldPrune = OPT_PRUNE;

  if (OPT_QUICK) {
    const { totalCount: liveTotal, list: page1 } = await fetchPostListPage(1, 30);
    const hasNew = page1.some((p) => !fs.existsSync(path.join(POSTS_DIR, `${p.logNo}.md`)));
    const countChanged = liveTotal !== prevTotalCount;
    if (!hasNew && !countChanged) {
      const summary = await writeLastSync({
        changed: false,
        added: 0,
        updated: 0,
        pruned: 0,
        failed: 0,
        total: liveTotal,
        addedTitles: [],
      });
      console.log(`Quick check: no changes (total=${liveTotal})`);
      console.log("DONE:", JSON.stringify(summary));
      return;
    }
    console.log(
      `Quick check detected change (hasNew=${hasNew}, total ${prevTotalCount} -> ${liveTotal}); fetching full list...`
    );
    postList = await fetchPostList();
    fullListFetched = true;
    if (liveTotal < prevTotalCount) shouldPrune = true;
    console.log(`Saved ${postList.length} posts to data/post-list.json`);
  } else if (OPT_SKIP_LIST && fs.existsSync(POST_LIST_FILE)) {
    postList = prevPosts;
    console.log(`Loaded ${postList.length} cached posts`);
  } else {
    postList = await fetchPostList();
    fullListFetched = true;
    console.log(`Saved ${postList.length} posts to data/post-list.json`);
  }

  let targets = postList;
  const refreshSet = new Set();
  if (OPT_REFRESH_RECENT > 0) {
    for (const p of postList.slice(0, OPT_REFRESH_RECENT)) {
      refreshSet.add(p.logNo);
    }
  }

  if (OPT_RETRY_FAILED) {
    if (!fs.existsSync(FAILED_FILE)) {
      console.log("No data/failed.json found.");
      return;
    }
    const failedList = JSON.parse(await fsp.readFile(FAILED_FILE, "utf-8"));
    const failedSet = new Set(failedList.map((f) => String(f.logNo)));
    targets = postList.filter((p) => failedSet.has(p.logNo));
    console.log(`Retrying ${targets.length} failed posts...`);
  } else if (OPT_LOGNOS) {
    const wanted = new Set(OPT_LOGNOS);
    const byId = new Map(postList.map((p) => [p.logNo, p]));
    targets = [];
    for (const id of wanted) {
      targets.push(byId.get(id) || { logNo: id, title: "", categoryNo: "", parentCategoryNo: "", addDate: "" });
    }
    console.log(`Targeting ${targets.length} specified logNos`);
  } else if (OPT_LIMIT) {
    targets = postList.slice(0, OPT_LIMIT);
    console.log(`Limiting to first ${targets.length} posts`);
  }

  const stats = {
    total: targets.length,
    ok: 0,
    added: 0,
    updated: 0,
    unchanged: 0,
    skipped: 0,
    failed: 0,
    seOne: 0,
    legacy: 0,
    emptyBody: 0,
    imgCount: 0,
    imgFailed: 0,
  };
  const addedTitles = [];
  const failed = [];
  let cursor = 0;
  let processed = 0;
  const startTime = Date.now();

  async function worker() {
    while (true) {
      if (abortedDueToBlock) break;
      const idx = cursor++;
      if (idx >= targets.length) break;
      const item = targets[idx];
      try {
        const forceOverwrite = OPT_FORCE || refreshSet.has(item.logNo);
        const res = await processPost(item, catMap, { forceOverwrite });
        if (res.status === "skipped") {
          stats.skipped++;
        } else {
          stats.ok++;
          if (res.status === "added") {
            stats.added++;
            addedTitles.push(res.title || item.logNo);
          } else if (res.status === "updated") {
            stats.updated++;
          } else if (res.status === "unchanged") {
            stats.unchanged++;
          }
          if (res.editor === "se-one") stats.seOne++;
          else stats.legacy++;
          if (res.bodyLen === 0) stats.emptyBody++;
          stats.imgCount += res.imgCount;
          stats.imgFailed += res.imgFailed;
          await sleep(OPT_DELAY);
        }
      } catch (err) {
        stats.failed++;
        failed.push({ logNo: item.logNo, title: item.title, error: err.message });
        console.error(`[FAIL] ${item.logNo} (${item.title}): ${err.message}`);
      }
      processed++;
      if (processed % 50 === 0 || processed === targets.length) {
        const sec = ((Date.now() - startTime) / 1000).toFixed(1);
        console.log(
          `Progress ${processed}/${targets.length} (${sec}s) | ok=${stats.ok} (add=${stats.added} upd=${stats.updated} unch=${stats.unchanged}) skip=${stats.skipped} fail=${stats.failed} imgs=${stats.imgCount} (imgFail=${stats.imgFailed})`
        );
      }
    }
  }

  const workers = Array.from({ length: OPT_CONCURRENCY }, () => worker());
  await Promise.all(workers);

  let pruned = 0;
  if (shouldPrune && fullListFetched && !abortedDueToBlock) {
    pruned = await pruneMissingPosts(postList, prevTotalCount);
  }

  if (OPT_RETRY_FAILED || (!OPT_LOGNOS && !OPT_LIMIT)) {
    await fsp.writeFile(FAILED_FILE, JSON.stringify(failed, null, 2) + "\n", "utf-8");
  }

  const summary = await writeLastSync({
    changed: stats.added > 0 || stats.updated > 0 || pruned > 0,
    added: stats.added,
    updated: stats.updated,
    pruned,
    failed: stats.failed,
    total: postList.length,
    addedTitles: addedTitles.slice(0, 10),
  });

  console.log("DONE:", JSON.stringify({ ...stats, pruned, changed: summary.changed }));
  if (abortedDueToBlock) {
    console.error("ABORTED: Repeated block/CAPTCHA detected. Stopping safely.");
    process.exit(2);
  }
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
