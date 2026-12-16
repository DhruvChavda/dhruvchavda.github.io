// Build-time Open Graph images (1200x630 PNG) for link previews on LinkedIn, X, Slack, etc.
// Generates /og/default.png, /og/blogs.png and /og/blogs/<post-id>.png.
import { getCollection } from "astro:content";
import { isPublished } from "../../utils/posts";
import { OGImageRoute } from "astro-og-canvas";

interface OGPage {
  title: string;
  description: string;
}

// Same filter as the blog pages: drafts and future posts get a card in dev only
const posts = await getCollection("blog", isPublished);

const pages: Record<string, OGPage> = {
  default: {
    title: "Dhruv Chavda",
    description: "DevOps/SRE · Cloud Architecture · Infra Security & Governance",
  },
  blogs: {
    title: "Blogs",
    description: "DevOps, Kubernetes and platform engineering, by Dhruv Chavda",
  },
  ...Object.fromEntries(
    posts.map((post) => [
      `blogs/${post.id}`,
      {
        title: post.data.title,
        description: `Dhruv Chavda · ${post.data.category.join(" · ")}`,
      },
    ])
  ),
};

const FONT_DIR = "./node_modules/@fontsource/onest/files";

export const { getStaticPaths, GET } = await OGImageRoute({
  pages,
  getImageOptions: (_path, page: OGPage) => ({
    title: page.title,
    description: page.description,
    // Round-cropped copy of public/pictures/potrait.webp (transparent corners)
    logo: { path: "./src/assets/og-avatar.png", size: [110] },
    // Matches the site background: purple glow fading into near-black
    bgGradient: [
      [38, 36, 72],
      [5, 5, 5],
    ],
    border: { color: [254, 240, 138], width: 14, side: "inline-start" },
    padding: 70,
    fonts: [`${FONT_DIR}/onest-latin-700-normal.woff`, `${FONT_DIR}/onest-latin-400-normal.woff`],
    font: {
      title: { families: ["Onest"], weight: "Bold", size: 64, lineHeight: 1.15, color: [255, 255, 255] },
      description: { families: ["Onest"], weight: "Normal", size: 30, lineHeight: 1.4, color: [190, 190, 210] },
    },
  }),
});
