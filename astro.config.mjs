import { defineConfig } from "astro/config";
import tailwindcss from "@tailwindcss/vite";
import { unified } from "@astrojs/markdown-remark";
import fs from "node:fs";
import path from "node:path";

const MEDIA_IMAGES_DIR = path.resolve("./media/images");

const MIME_MAP = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
};

function devMediaPlugin() {
  return {
    name: "serve-media-images-dev",
    configureServer(server) {
      server.middlewares.use("/images", (req, res, next) => {
        const cleanPath = decodeURIComponent((req.url || "").split("?")[0]);
        const target = path.resolve(MEDIA_IMAGES_DIR, "." + cleanPath);
        if (!target.startsWith(MEDIA_IMAGES_DIR + path.sep)) {
          res.statusCode = 403;
          res.end("Forbidden");
          return;
        }
        if (fs.existsSync(target) && fs.statSync(target).isFile()) {
          const ext = path.extname(target).toLowerCase();
          res.setHeader("Content-Type", MIME_MAP[ext] || "application/octet-stream");
          fs.createReadStream(target).pipe(res);
          return;
        }
        next();
      });
    },
  };
}

export default defineConfig({
  site: "https://blog.jochanyang.com",
  output: "static",
  trailingSlash: "always",
  markdown: {
    // Astro 7 기본 처리기(satteri) 대신 기존 remark/rehype 처리기를 써서 출력(따옴표·엔티티 등)을 그대로 유지한다.
    processor: unified(),
    shikiConfig: {
      themes: {
        light: "github-light",
        dark: "github-dark",
      },
      wrap: false,
    },
  },
  vite: {
    plugins: [tailwindcss(), devMediaPlugin()],
  },
});
