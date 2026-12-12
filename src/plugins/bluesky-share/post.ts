import { lexicons } from "@atproto/api";
import type { AppBskyFeedPost } from "@atproto/api";

import type { Post } from "../../../emdash-env.ts";
import { toPublicPost } from "../../lib/posts.ts";

export const SITE_ORIGIN = "https://blog.iamjkahn.com";
const encoder = new TextEncoder();
const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

function shorten(text: string, graphemes: number, bytes: number): string {
  let result = "";
  let count = 0;
  for (const { segment } of segmenter.segment(text)) {
    if (
      ++count > graphemes ||
      encoder.encode(result + segment).length > bytes
    ) {
      break;
    }
    result += segment;
  }
  return result;
}

function announcementText(text: string): string {
  if (shorten(text, 300, 3000) === text) {
    return text;
  }

  let complete = "";
  const sentences = new Intl.Segmenter("en", { granularity: "sentence" });
  for (const { segment, index } of sentences.segment(text)) {
    const candidate = text.slice(0, index + segment.length).trimEnd();
    if (shorten(candidate, 300, 3000) !== candidate) {
      break;
    }
    if (/[.!?。！？]["'”’)\]]*$/u.test(candidate)) {
      complete = candidate;
    }
  }
  if (complete) {
    return complete;
  }

  const bounded = shorten(text, 299, 2997);
  const words = bounded.replace(/\s+\S*$/u, "").trimEnd();
  return (words || bounded.trimEnd()) + "…";
}

function optionalPostText(value: unknown): string | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error("INVALID_POST");
  }
  return value;
}

/** Convert the host's saved content shape, not unsaved editor fields. */
export function announcement(
  content: {
    id?: unknown;
    slug?: unknown;
    data?: unknown;
    publishedAt?: unknown;
    createdAt?: unknown;
    updatedAt?: unknown;
  },
  createdAt: string,
): AppBskyFeedPost.Record {
  const { data, slug, publishedAt } = content;
  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    !("title" in data) ||
    typeof data.title !== "string" ||
    !data.title.trim() ||
    typeof publishedAt !== "string" ||
    (slug !== null && typeof slug !== "string")
  ) {
    throw new Error("INVALID_POST");
  }
  const title = data.title;
  const post: Post = {
    id: String(content.id),
    slug,
    status: "published",
    title,
    excerpt: optionalPostText("excerpt" in data ? data.excerpt : undefined),
    legacy_route: optionalPostText(
      "legacy_route" in data ? data.legacy_route : undefined,
    ),
    redirect_link: optionalPostText(
      "redirect_link" in data ? data.redirect_link : undefined,
    ),
    publishedAt: new Date(publishedAt),
    createdAt: new Date(String(content.createdAt)),
    updatedAt: new Date(String(content.updatedAt)),
  };
  const publicPost = toPublicPost(post);
  if (!publicPost) {
    throw new Error("INVALID_DESTINATION");
  }
  const destination = new URL(publicPost.href, SITE_ORIGIN);
  if (
    !["https:", "http:"].includes(destination.protocol) ||
    destination.username ||
    destination.password
  ) {
    throw new Error("INVALID_DESTINATION");
  }
  const url = destination.href;
  const text = announcementText(publicPost.excerpt?.trim() || title.trim());
  const record: AppBskyFeedPost.Record = {
    $type: "app.bsky.feed.post",
    text,
    createdAt,
    embed: {
      $type: "app.bsky.embed.external",
      external: {
        uri: url,
        title: shorten(title, 300, 3000),
        description: shorten(publicPost.excerpt ?? "", 1000, 10_000),
      },
    },
  };
  // The installed lexicon limits text to 300 graphemes and 3000 UTF-8 bytes.
  lexicons.assertValidRecord("app.bsky.feed.post", record);
  return record;
}
