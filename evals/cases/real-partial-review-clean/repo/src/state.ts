import type { ReviewComment, Review } from "./types.js";

const SHA_RE = /<!-- reviewer:sha=([a-f0-9]{7,40}) -->/;

export const shaMarker = (sha: string) => `<!-- reviewer:sha=${sha} -->`;

/** Head commit of the most recent review. The next run only looks at commits after it. */
export function lastReviewedSha(reviews: Review[]): string | null {
  let sha: string | null = null;
  for (const r of reviews) sha = SHA_RE.exec(r.body)?.[1] ?? sha;
  return sha;
}

export function openComments(comments: ReviewComment[]): ReviewComment[] {
  return comments.filter((c) => !c.resolved);
}
