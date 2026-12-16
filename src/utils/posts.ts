import type { CollectionEntry } from "astro:content";

/**
 * Whether a blog post is part of the built site. Production builds hide drafts
 * and posts whose pubDate is still in the future; the dev server shows everything.
 *
 * A future-dated post goes live with the first build on or after its pubDate
 * (00:00 UTC that day). The deploy workflow rebuilds daily so this happens
 * without a push.
 */
export function isPublished({ data }: CollectionEntry<"blog">): boolean {
  if (!import.meta.env.PROD) return true;
  return data.draft !== true && data.pubDate.valueOf() <= Date.now();
}
