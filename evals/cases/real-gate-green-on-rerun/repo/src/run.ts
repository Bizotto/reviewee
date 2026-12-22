import { fetchComments, fetchDiff, fetchReviews, postReview } from "./github.js";
import { lastReviewedSha, openComments, shaMarker } from "./state.js";
import type { Finding } from "./types.js";

export interface Outcome {
  /** The check is required to merge; it fails when this is true. */
  failed: boolean;
  message: string;
}

const isBlocking = (f: Finding) => f.severity === "high";

export async function run(
  headSha: string,
  review: (diff: string) => Promise<Finding[]>,
): Promise<Outcome> {
  const last = lastReviewedSha(await fetchReviews());
  if (last === headSha) {
    return { failed: false, message: "no new changes since the last review" };
  }
  const diff = await fetchDiff(last, headSha);
  const known = new Set(openComments(await fetchComments()).map((c) => `${c.path}:${c.title}`));
  const findings = (await review(diff)).filter((f) => !known.has(`${f.path}:${f.title}`));
  await postReview(findings, shaMarker(headSha));
  const blocking = findings.filter(isBlocking);
  return { failed: blocking.length > 0, message: `${blocking.length} blocking finding(s)` };
}
