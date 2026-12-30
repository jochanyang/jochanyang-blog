import { getAllPostsSorted } from "../lib/blog";

// www 첫 화면 'Blog' 카드의 최근 글 5개 (www 가 /recent/blog.json 으로 같은 파일을 읽는다)
export async function GET() {
  const posts = await getAllPostsSorted();
  const items = posts.slice(0, 5).map((post) => ({
    title: post.data.title,
    url: `https://blog.jochanyang.com/posts/${post.data.logNo}/`,
    date: post.data.date,
  }));
  return new Response(JSON.stringify({ items }), { headers: { "Content-Type": "application/json; charset=utf-8" } });
}
