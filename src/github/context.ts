import type { getOctokit } from "@actions/github";
import { type ExistingBotComment, FINGERPRINT_RE, type PullRequestInfo, SHA_RE } from "../types.js";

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

/**
 * Collects the bot's previous inline comments (fingerprints) and the last reviewed SHA.
 * Markers are only trusted from `botLogins`; anyone can write a marker into a comment,
 * and a forged one would suppress findings or make us skip the review.
 */
export async function fetchBotState(
  octokit: Octokit,
  pr: PullRequestInfo,
  botLogins: string[] = ["github-actions[bot]"],
): Promise<{ existingComments: ExistingBotComment[]; lastReviewedSha: string | null }> {
  const base = { owner: pr.owner, repo: pr.repo, pull_number: pr.number, per_page: 100 };
  const [comments, reviews] = await Promise.all([
    octokit.paginate(octokit.rest.pulls.listReviewComments, base),
    octokit.paginate(octokit.rest.pulls.listReviews, base),
  ]);
  const trusted = (login: string | undefined) => !!login && botLogins.includes(login);

  const existingComments: ExistingBotComment[] = [];
  for (const c of comments) {
    if (!trusted(c.user?.login)) continue;
    const fp = FINGERPRINT_RE.exec(c.body ?? "")?.[1];
    if (fp)
      existingComments.push({ id: c.id, path: c.path, line: c.line ?? null, fingerprint: fp });
  }

  let lastReviewedSha: string | null = null;
  let latest = "";
  for (const r of reviews) {
    if (!trusted(r.user?.login)) continue;
    const sha = SHA_RE.exec(r.body ?? "")?.[1];
    const at = r.submitted_at ?? "";
    if (sha && at >= latest) {
      latest = at;
      lastReviewedSha = sha;
    }
  }
  return { existingComments, lastReviewedSha };
}

/** Full PR diff, or the delta since `lastReviewedSha` when that is a clean fast-forward. */
export async function fetchDiff(
  octokit: Octokit,
  pr: PullRequestInfo,
  lastReviewedSha: string | null,
): Promise<{ text: string; incremental: boolean }> {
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
      if ((err as { status?: number }).status !== 404) throw err;
    }
  }

  const { data } = await octokit.rest.pulls.get({
    owner: pr.owner,
    repo: pr.repo,
    pull_number: pr.number,
    mediaType: { format: "diff" },
  });
  return { text: data as unknown as string, incremental: false };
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
