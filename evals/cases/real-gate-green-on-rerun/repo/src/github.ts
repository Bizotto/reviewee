import type { Finding, Review, ReviewComment } from "./types.js";

/** Whole pull request when `since` is null, otherwise only the commits after it. */
export declare function fetchDiff(since: string | null, head: string): Promise<string>;
export declare function fetchReviews(): Promise<Review[]>;
/** Comments posted by earlier runs, with the state of their threads. */
export declare function fetchComments(): Promise<ReviewComment[]>;
export declare function postReview(findings: Finding[], marker: string): Promise<void>;
