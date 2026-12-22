import rss from "@astrojs/rss";
import { getAllPostsSorted } from "../lib/blog";

export async function GET(context) {
  const posts = await getAllPostsSorted();
  return rss({
    title: "개발자 조찬양 💻 | 블로그",
    description: "개발자 조찬양의 일상 기록, 작업 메모 아카이브 💻",
    site: context.site || "https://blog.jochanyang.com",
    items: posts.slice(0, 50).map((post) => ({
      title: post.data.title,
      pubDate: new Date(post.data.date),
      description: post.data.excerpt || post.data.title,
      link: `/posts/${post.data.logNo}/`,
    })),
    customData: `<language>ko-KR</language>`,
  });
}
