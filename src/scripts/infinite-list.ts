// 글 목록 무한 스크롤: 아래로 내려가면 다음 페이지(/2/, /page/2/ ...)의 HTML 을 받아 글만 이어 붙인다.
// 페이지 주소는 그대로 남아 있어 JS 가 꺼져 있거나 검색엔진이 읽을 때는 기존 페이지네이션이 동작한다.
const list = document.querySelector<HTMLElement>("[data-post-list]");
const nav = document.querySelector<HTMLElement>("[data-pagination]");
const sentinel = document.querySelector<HTMLElement>("[data-list-sentinel]");
const retry = sentinel?.querySelector<HTMLButtonElement>("button");
const status = sentinel?.querySelector<HTMLElement>("[role=status]");

const nextOf = (root: ParentNode) => root.querySelector<HTMLAnchorElement>("[data-pagination] a[rel=next]")?.getAttribute("href") ?? null;

if (list && nav && sentinel && retry && status) {
  const AHEAD = 1500; // 바닥에 닿기 전에 미리 받아 둘 거리(px)
  const KEY = `list-scroll:${location.pathname}`;
  const hrefOf = (el: Element) => el.querySelector("a")?.getAttribute("href") ?? "";
  const seen = new Set(Array.from(list.children, hrefOf));

  let next = nextOf(document);
  let loaded = 0; // 이어 붙인 페이지 수
  let busy = false;

  const loadNext = async () => {
    const res = await fetch(next!);
    if (!res.ok) throw new Error(String(res.status));
    const doc = new DOMParser().parseFromString(await res.text(), "text/html");
    const items = doc.querySelector("[data-post-list]");
    if (!items) throw new Error("no list");
    for (const el of Array.from(items.children)) {
      // 보는 사이 새 글이 올라오면 페이지 경계가 밀려 같은 글이 또 올 수 있다
      const href = hrefOf(el);
      if (seen.has(href)) continue;
      seen.add(href);
      list.appendChild(document.importNode(el, true));
    }
    next = nextOf(doc);
    loaded++;
  };

  const run = async (wanted: () => boolean) => {
    if (busy) return;
    busy = true;
    retry.hidden = true;
    status.textContent = "불러오는 중…";
    try {
      while (next && wanted()) await loadNext();
      status.textContent = "";
    } catch {
      status.textContent = "";
      retry.hidden = false; // 자동으로 되풀이하지 않고 눌러서 다시 시도
    }
    busy = false;
    if (!next) {
      io.disconnect();
      sentinel.hidden = true;
    }
  };

  const nearBottom = () => sentinel.getBoundingClientRect().top < window.innerHeight + AHEAD;
  const io = new IntersectionObserver(
    (entries) => entries.some((e) => e.isIntersecting) && retry.hidden && run(nearBottom),
    { rootMargin: `0px 0px ${AHEAD}px 0px` },
  );
  retry.addEventListener("click", () => run(nearBottom));

  // 글을 보고 뒤로 오면 보던 만큼 다시 불러와 그 자리로 돌아간다
  const restore = async () => {
    const type = (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type;
    if (type !== "back_forward" && type !== "reload") return;
    let saved: { pages: number; y: number } | null = null;
    try {
      saved = JSON.parse(sessionStorage.getItem(KEY) || "null");
    } catch {}
    if (!saved?.pages) return;
    const { pages, y } = saved;
    let moved = false; // 그 사이 직접 스크롤했으면 끌어가지 않는다
    const onMove = () => (moved = true);
    const events = ["wheel", "touchstart", "keydown", "pointerdown"];
    events.forEach((n) => addEventListener(n, onMove, { passive: true }));
    history.scrollRestoration = "manual";
    await run(() => loaded < pages && !moved);
    if (!moved) scrollTo({ top: y, behavior: "instant" });
    events.forEach((n) => removeEventListener(n, onMove));
    history.scrollRestoration = "auto";
  };

  addEventListener("pagehide", () => {
    try {
      sessionStorage.setItem(KEY, JSON.stringify({ pages: loaded, y: scrollY }));
    } catch {}
  });

  if (next) {
    nav.hidden = true;
    sentinel.hidden = false;
    restore().finally(() => next && io.observe(sentinel));
  }
}
