import { defineCollection, z } from "astro:content";
import { glob } from "astro/loaders";

const posts = defineCollection({
  loader: glob({ pattern: "**/*.md", base: "./src/content/posts" }),
  schema: z.object({
    title: z.string(),
    logNo: z.string(),
    date: z.string(),
    categoryNo: z.string().default(""),
    categoryName: z.string().default(""),
    parentCategoryNo: z.string().default(""),
    parentCategoryName: z.string().default(""),
    tags: z.array(z.string()).default([]),
    excerpt: z.string().default(""),
    thumbnail: z.string().nullable().default(null),
    editor: z.enum(["se-one", "legacy", "markdown"]).default("markdown"),
    naverUrl: z.string().optional(),
    instagramUrl: z.string().optional(),
    instagramId: z.string().optional(),
    instagramSource: z.string().optional(),
  }),
});

export const collections = { posts };
