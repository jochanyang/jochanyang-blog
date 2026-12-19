import { getAllPostsSorted, getCategoriesList } from "../lib/blog";

function escXml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export async function GET(context) {
  const site = (context.site ? context.site.toString() : "https://blog.jochanyang.com").replace(/\/+$/, "");
  const posts = await getAllPostsSorted();
  const categories = getCategoriesList();

  const latestDate = posts[0]?.data.date ? posts[0].data.date.slice(0, 10) : new Date().toISOString().slice(0, 10);

  const urls = [
    { loc: `${site}/`, lastmod: latestDate, changefreq: "daily", priority: "1.0" },
    { loc: `${site}/categories/`, lastmod: latestDate, changefreq: "weekly", priority: "0.7" },
    { loc: `${site}/archive/`, lastmod: latestDate, changefreq: "weekly", priority: "0.6" },
  ];

  for (const c of categories) {
    urls.push({
      loc: `${site}/categories/${c.categoryNo}/`,
      lastmod: latestDate,
      changefreq: "weekly",
      priority: "0.6",
    });
  }

  for (const post of posts) {
    const lastmod = (post.data.date || "").slice(0, 10);
    urls.push({
      loc: `${site}/posts/${post.data.logNo}/`,
      lastmod: /^\d{4}-\d{2}-\d{2}$/.test(lastmod) ? lastmod : latestDate,
      changefreq: "monthly",
      priority: "0.8",
    });
  }

  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    urls
      .map(
        (u) =>
          `  <url>\n` +
          `    <loc>${escXml(u.loc)}</loc>\n` +
          `    <lastmod>${escXml(u.lastmod)}</lastmod>\n` +
          `    <changefreq>${u.changefreq}</changefreq>\n` +
          `    <priority>${u.priority}</priority>\n` +
          `  </url>`
      )
      .join("\n") +
    `\n</urlset>\n`;

  return new Response(xml, {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
    },
  });
}
