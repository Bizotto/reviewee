import type { getOctokit } from "@actions/github";
import {
  type ExistingBotComment,
  FINGERPRINT_RE,
  META_RE,
  type PullRequestInfo,
  type ReviewState,
  type Severity,
  SHA_RE,
  STATE_RE,
} from "../types.js";

export type Octokit = ReturnType<typeof getOctokit>;

export async function fetchPullRequest(
  octokit: Octokit,
  owner: string,
  repo: string,
  number: number,
): Promise<PullRequestInfo> {
  const { data } = await octokit.rest.pulls.get({ owner, repo, pull_number: number });
  return {
    owner,
    repo,
    number,
    title: data.title,
    body: data.body ?? "",
    author: data.user?.login ?? "",
    baseSha: data.base.sha,
    headSha: data.head.sha,
    draft: data.draft ?? false,
    fromFork: data.head.repo?.full_name !== data.base.repo.full_name,
    labels: data.labels.map((l) => l.name),
  };
}

/**
 * Reads a file at a given ref. SECURITY: `.review-agent.yml` and `REVIEW.md` must be read
 * from the BASE sha, never the PR head. Otherwise a PR could rewrite the bot's own
 * instructions (ignore globs, "report nothing", prompt injection) and review itself.
 */
export async function fetchRepoFileAtRef(
  octokit: Octokit,
  owner: string,
  repo: string,
  path: string,
  ref: string,
): Promise<string | null> {
  try {
    const { data } = await octokit.rest.repos.getContent({ owner, repo, path, ref });
    if (Array.isArray(data) || data.type !== "file" || !("content" in data)) return null;
    return Buffer.from(data.content, "base64").toString("utf8");
  } catch (err) {
    if ((err as { status?: number }).status === 404) return null;
    throw err;
  }
}

export interface BotState {
  existingComments: ExistingBotComment[];
  /** Head of the last review that ran to completion. */
  lastReviewedSha: string | null;
  /** State left by that review. */
  state?: ReviewState;
  /** That review, so its markers can be moved forward without posting a new one. */
  lastReview?: { id: number; body: string };
  /** Set when thread resolution could not be read; every thread then counts as open. */
  threadsError?: string;
}

function parseState(body: string): ReviewState | undefined {
  const raw = STATE_RE.exec(body)?.[1];
  if (!raw) return undefined;
  try {
    const s = JSON.parse(decodeURIComponent(raw)) as Partial<ReviewState>;
    return { pending: s.pending ?? [], openGate: s.openGate ?? [] };
  } catch {
    return undefined;
  }
}

/** Title of a posted finding: what follows the bold label on the first line. */
function commentTitle(body: string): string | undefined {
  return /^\*\*\[.+?\*\* (.+)$/m.exec(body)?.[1];
}

/** Ids of the review comments that start a resolved thread. REST doesn't expose resolution. */
async function fetchResolvedThreads(octokit: Octokit, pr: PullRequestInfo): Promise<Set<number>> {
  interface Page {
    repository: {
      pullRequest: {
        reviewThreads: {
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
          nodes: { isResolved: boolean; comments: { nodes: { databaseId: number }[] } }[];
        };
      };
    };
  }
  const resolved = new Set<number>();
  let after: string | null = null;
  do {
    const page: Page = await octokit.graphql<Page>(
      `query($owner: String!, $repo: String!, $number: Int!, $after: String) {
        repository(owner: $owner, name: $repo) {
          pullRequest(number: $number) {
            reviewThreads(first: 100, after: $after) {
              pageInfo { hasNextPage endCursor }
              nodes { isResolved comments(first: 1) { nodes { databaseId } } }
            }
          }
        }
      }`,
      { owner: pr.owner, repo: pr.repo, number: pr.number, after },
    );
    const threads = page.repository.pullRequest.reviewThreads;
    for (const t of threads.nodes) {
      const id = t.comments.nodes[0]?.databaseId;
      if (t.isResolved && id !== undefined) resolved.add(id);
    }
    after = threads.pageInfo.hasNextPage ? threads.pageInfo.endCursor : null;
  } while (after);
  return resolved;
}

/**
 * Collects the bot's previous inline comments (fingerprints) and the last reviewed SHA.
 * Markers are only trusted from `botLogins`; anyone can write a marker into a comment,
 * and a forged one would suppress findings or make us skip the review.
 */
export async function fetchBotState(
  octokit: Octokit,
  pr: PullRequestInfo,
  botLogins: string[] = ["github-actions[bot]"],
): Promise<BotState> {
  const base = { owner: pr.owner, repo: pr.repo, pull_number: pr.number, per_page: 100 };
  const [comments, reviews] = await Promise.all([
    octokit.paginate(octokit.rest.pulls.listReviewComments, base),
    octokit.paginate(octokit.rest.pulls.listReviews, base),
  ]);
  const trusted = (login: string | undefined) => !!login && botLogins.includes(login);

  const existingComments: ExistingBotComment[] = [];
  for (const c of comments) {
    if (!trusted(c.user?.login)) continue;
    const body = c.body ?? "";
    const fp = FINGERPRINT_RE.exec(body)?.[1];
    if (!fp) continue;
    const comment: ExistingBotComment = {
      id: c.id,
      path: c.path,
      line: c.line ?? null,
      fingerprint: fp,
    };
    const m = META_RE.exec(body);
    if (m?.[1]) {
      comment.meta = { target: m[1], severity: m[2] as Severity, gated: m[3] === "gate" };
      comment.title = commentTitle(body);
      comment.url = c.html_url;
    }
    existingComments.push(comment);
  }

  let threadsError: string | undefined;
  if (existingComments.length > 0) {
    try {
      const resolved = await fetchResolvedThreads(octokit, pr);
      for (const c of existingComments) if (resolved.has(c.id)) c.resolved = true;
    } catch (err) {
      threadsError = err instanceof Error ? err.message : String(err);
    }
  }

  let lastReviewedSha: string | null = null;
  let latest = "";
  let lastReview: BotState["lastReview"];
  for (const r of reviews) {
    if (!trusted(r.user?.login)) continue;
    const sha = SHA_RE.exec(r.body ?? "")?.[1];
    const at = r.submitted_at ?? "";
    if (sha && at >= latest) {
      latest = at;
      lastReviewedSha = sha;
      lastReview = { id: r.id, body: r.body ?? "" };
    }
  }
  const state = lastReview ? parseState(lastReview.body) : undefined;
  return { existingComments, lastReviewedSha, state, lastReview, threadsError };
}

export interface FetchedDiff {
  text: string;
  incremental: boolean;
  /** Changed files GitHub sent no diff for (too large or binary). */
  unavailable?: string[];
}

const statusOf = (err: unknown) => (err as { status?: number }).status;

/** Full PR diff, or the delta since `lastReviewedSha` when that is a clean fast-forward. */
export async function fetchDiff(
  octokit: Octokit,
  pr: PullRequestInfo,
  lastReviewedSha: string | null,
): Promise<FetchedDiff> {
  if (lastReviewedSha === pr.headSha) return { text: "", incremental: true };

  if (lastReviewedSha) {
    try {
      // The "diff" media type drops the JSON body (no status), so check status first.
      const status = await compareStatus(octokit, pr, lastReviewedSha);
      if (status === "ahead") {
        const res = await octokit.rest.repos.compareCommitsWithBasehead({
          owner: pr.owner,
          repo: pr.repo,
          basehead: `${lastReviewedSha}...${pr.headSha}`,
          mediaType: { format: "diff" },
        });
        return { text: res.data as unknown as string, incremental: true };
      }
    } catch (err) {
      // 404: the commit is gone. 406: the delta is too large for the diff media type.
      if (statusOf(err) !== 404 && statusOf(err) !== 406) throw err;
    }
  }

  try {
    const { data } = await octokit.rest.pulls.get({
      owner: pr.owner,
      repo: pr.repo,
      pull_number: pr.number,
      mediaType: { format: "diff" },
    });
    return { text: data as unknown as string, incremental: false };
  } catch (err) {
    // GitHub refuses whole diffs over 20,000 lines or 300 files; the files API still lists them.
    if (statusOf(err) !== 406) throw err;
    return { ...(await diffFromFiles(octokit, pr)), incremental: false };
  }
}

/** Quotes a path the way git does when it holds characters that would break a header line. */
function quotePath(p: string): string {
  if (!/["\\\n\t\r]/.test(p)) return p;
  const escaped = p
    .replace(/[\\"]/g, "\\$&")
    .replaceAll("\n", "\\n")
    .replaceAll("\t", "\\t")
    .replaceAll("\r", "\\r");
  return `"${escaped}"`;
}

/** Rebuilds a unified diff from the per-file patches (up to 3,000 files, GitHub's limit). */
async function diffFromFiles(
  octokit: Octokit,
  pr: PullRequestInfo,
): Promise<{ text: string; unavailable: string[] }> {
  const files = await octokit.paginate(octokit.rest.pulls.listFiles, {
    owner: pr.owner,
    repo: pr.repo,
    pull_number: pr.number,
    per_page: 100,
  });
  const out: string[] = [];
  const unavailable: string[] = [];
  for (const f of files) {
    const noContentChange = f.status === "removed" || (f.status === "renamed" && f.changes === 0);
    if (f.patch === undefined && !noContentChange) {
      unavailable.push(f.filename);
      continue;
    }
    const from = f.previous_filename ?? f.filename;
    const a = quotePath(`a/${from}`);
    const b = quotePath(`b/${f.filename}`);
    out.push(`diff --git ${a} ${b}`);
    if (f.status === "added") out.push("new file mode 100644");
    if (f.status === "removed") out.push("deleted file mode 100644");
    if (f.status === "renamed") {
      out.push(`rename from ${quotePath(from)}`, `rename to ${quotePath(f.filename)}`);
    }
    if (f.patch !== undefined) {
      out.push(`--- ${f.status === "added" ? "/dev/null" : a}`);
      out.push(`+++ ${f.status === "removed" ? "/dev/null" : b}`);
      out.push(f.patch);
    }
  }
  return { text: out.length ? `${out.join("\n")}\n` : "", unavailable };
}

async function compareStatus(octokit: Octokit, pr: PullRequestInfo, last: string): Promise<string> {
  const { data } = await octokit.rest.repos.compareCommitsWithBasehead({
    owner: pr.owner,
    repo: pr.repo,
    basehead: `${last}...${pr.headSha}`,
    per_page: 1,
  });
  return data.status;
}
