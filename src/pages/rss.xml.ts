import rss from "@astrojs/rss";
import { getCollection } from "astro:content";
import { isPublished } from "../utils/posts";
import type { APIContext } from "astro";

// Feed readers resolve links against the feed, not the site, so make
// root-relative src/href attributes (e.g. /pictures/blog/x.svg) absolute.
function absolutizeUrls(html: string, site: URL): string {
  const origin = site.origin;
  return html.replace(/(\s(?:src|href))="\/(?!\/)/g, `$1="${origin}/`);
}

export async function GET(context: APIContext) {
  const site = context.site!;
  const posts = (await getCollection("blog", isPublished)).sort(
    (a, b) => b.data.pubDate.valueOf() - a.data.pubDate.valueOf()
  );

  return rss({
    title: "Dhruv Chavda's Blogs",
    description: "DevOps, Kubernetes, and Platform Engineering insights by Dhruv Chavda.",
    site,
    items: posts.map((post) => ({
      title: post.data.title,
      pubDate: post.data.pubDate,
      description: post.data.description,
      link: `/blogs/${post.id}/`,
      categories: [...post.data.category, ...post.data.tags],
      // Full post body. Markdown entries are pre-rendered by the glob loader;
      // .mdx entries have no `rendered` HTML and fall back to the description only.
      content: post.rendered?.html ? absolutizeUrls(post.rendered.html, site) : undefined,
    })),
  });
}
