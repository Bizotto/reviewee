import { describe, expect, it } from "vitest";
import {
  fetchBotState,
  fetchDiff,
  fetchPullRequest,
  fetchRepoFileAtRef,
  type Octokit,
} from "../src/github/context.js";
import { parseUnifiedDiff } from "../src/github/diff.js";
import { metaMarker, stateMarker } from "../src/types.js";
import { pr } from "./helpers.js";

const asOctokit = (o: unknown) => o as Octokit;
const fp = (h: string) => `<!-- review-agent:fp=${h} -->`;
const sha = (h: string) => `<!-- review-agent:sha=${h} -->`;
const BOT = { login: "github-actions[bot]" };
const MALLORY = { login: "mallory" };

describe("fetchBotState", () => {
  it("ignores markers forged by non-bot users", async () => {
    const octokit = {
      paginate: async (fn: (p: unknown) => unknown, p: unknown) => fn(p),
      rest: {
        pulls: {
          listReviewComments: () => [
            { id: 1, path: "a.ts", line: 3, body: `x ${fp("aaaa1111")}`, user: BOT },
            { id: 2, path: "a.ts", line: 4, body: fp("bbbb2222"), user: MALLORY },
            { id: 3, path: "b.ts", line: null, body: fp("cccc3333"), user: BOT },
            { id: 4, path: "b.ts", line: 1, body: "plain", user: BOT },
          ],
          listReviews: () => [
            { body: sha("1111111"), submitted_at: "2024-01-01T00:00:00Z", user: BOT },
            { body: sha("2222222"), submitted_at: "2024-01-03T00:00:00Z", user: BOT },
            { body: sha("9999999"), submitted_at: "2024-01-05T00:00:00Z", user: MALLORY },
            { body: sha("3333333"), submitted_at: "2024-01-02T00:00:00Z", user: BOT },
          ],
        },
      },
    };
    const s = await fetchBotState(asOctokit(octokit), pr);
    expect(s.existingComments).toEqual([
      { id: 1, path: "a.ts", line: 3, fingerprint: "aaaa1111" },
      { id: 3, path: "b.ts", line: null, fingerprint: "cccc3333" },
    ]);
    expect(s.lastReviewedSha).toBe("2222222");

    const custom = await fetchBotState(asOctokit(octokit), pr, ["mallory"]);
    expect(custom.lastReviewedSha).toBe("9999999");
  });

  it("reads finding metadata, state and resolved threads", async () => {
    const state = { pending: ["src/a--b é.ts"], openGate: [] };
    const thread = (databaseId: number, isResolved: boolean) => ({
      isResolved,
      comments: { nodes: [{ databaseId }] },
    });
    const pages = [[thread(1, true)], [thread(2, false)]];
    const octokit = {
      paginate: async (fn: (p: unknown) => unknown, p: unknown) => fn(p),
      graphql: async (_q: string, v: { after: string | null }) => {
        const i = v.after ? 1 : 0;
        const pageInfo = { hasNextPage: i === 0, endCursor: "next" };
        const reviewThreads = { pageInfo, nodes: pages[i] };
        return { repository: { pullRequest: { reviewThreads } } };
      },
      rest: {
        pulls: {
          listReviewComments: () =>
            [1, 2].map((id) => ({
              id,
              path: "a.ts",
              line: 3,
              html_url: `u${id}`,
              user: BOT,
              body: `**[alto] bug · provável** Título aqui\n\n${metaMarker({ target: "ARCH-1", severity: "high", gated: true })}\n${fp("aaaa1111")}`,
            })),
          listReviews: () => [
            {
              id: 9,
              body: `x\n${stateMarker(state)}\n${sha("1111111")}`,
              submitted_at: "2024-01-01T00:00:00Z",
              user: BOT,
            },
          ],
        },
      },
    };
    const s = await fetchBotState(asOctokit(octokit), pr);
    expect(s.threadsError).toBeUndefined();
    expect(s.state).toEqual(state);
    expect(s.lastReview?.id).toBe(9);
    expect(s.existingComments.map((c) => !!c.resolved)).toEqual([true, false]);
    expect(s.existingComments[0]).toMatchObject({
      meta: { target: "ARCH-1", severity: "high", gated: true },
      title: "Título aqui",
      url: "u1",
    });
  });

  it("returns empty state", async () => {
    const octokit = {
      paginate: async () => [],
      rest: { pulls: { listReviewComments: () => [], listReviews: () => [] } },
    };
    expect(await fetchBotState(asOctokit(octokit), pr)).toEqual({
      existingComments: [],
      lastReviewedSha: null,
    });
  });
});

describe("fetchDiff", () => {
  const make = (status: string) => {
    const calls: Record<string, unknown>[] = [];
    const octokit = {
      rest: {
        pulls: {
          get: async (p: Record<string, unknown>) => {
            calls.push({ api: "pulls.get", ...p });
            return { data: "FULL DIFF" };
          },
        },
        repos: {
          compareCommitsWithBasehead: async (p: Record<string, unknown>) => {
            calls.push({ api: "compare", ...p });
            if (status === "404") throw Object.assign(new Error("nf"), { status: 404 });
            if ((p.mediaType as { format?: string } | undefined)?.format === "diff") {
              return { data: "DELTA DIFF" };
            }
            return { data: { status } };
          },
        },
      },
    };
    return { octokit: asOctokit(octokit), calls };
  };

  it("returns nothing new when head is already reviewed", async () => {
    const { octokit, calls } = make("ahead");
    expect(await fetchDiff(octokit, pr, pr.headSha)).toEqual({ text: "", incremental: true });
    expect(calls).toEqual([]);
  });

  it("full diff when never reviewed", async () => {
    const { octokit, calls } = make("ahead");
    expect(await fetchDiff(octokit, pr, null)).toEqual({ text: "FULL DIFF", incremental: false });
    expect(calls[0]).toMatchObject({ mediaType: { format: "diff" }, pull_number: 7 });
  });

  it("incremental when compare is ahead", async () => {
    const { octokit, calls } = make("ahead");
    const out = await fetchDiff(octokit, pr, "1234567");
    expect(out).toEqual({ text: "DELTA DIFF", incremental: true });
    expect(calls.at(-1)).toMatchObject({ basehead: `1234567...${pr.headSha}` });
  });

  it("falls back to full when diverged, behind or 404", async () => {
    for (const s of ["diverged", "behind", "404"]) {
      const { octokit } = make(s);
      expect(await fetchDiff(octokit, pr, "1234567")).toEqual({
        text: "FULL DIFF",
        incremental: false,
      });
    }
  });
});

describe("fetchDiff on a PR too large for the diff endpoint", () => {
  const tooLarge = () => {
    throw Object.assign(new Error("diff exceeded the maximum"), { status: 406 });
  };
  const files = [
    { filename: "src/a.ts", status: "modified", changes: 2, patch: "@@ -1 +1 @@\n-old\n+new" },
    { filename: "src/new.ts", status: "added", changes: 1, patch: "@@ -0,0 +1 @@\n+x" },
    { filename: "src/gone.ts", status: "removed", changes: 9 },
    {
      filename: "src/to b/é.ts",
      previous_filename: "src/from.ts",
      status: "renamed",
      changes: 1,
      patch: "@@ -1 +1,2 @@\n keep\n+added",
    },
    { filename: "src/huge.ts", status: "modified", changes: 50_000 },
  ];
  const octokit = asOctokit({
    paginate: async (fn: () => unknown) => fn(),
    rest: {
      pulls: { get: async () => tooLarge(), listFiles: () => files },
      repos: {
        compareCommitsWithBasehead: async (p: { mediaType?: unknown }) =>
          p.mediaType ? tooLarge() : { data: { status: "ahead" } },
      },
    },
  });

  it.each([[null], ["1234567"]])("rebuilds it from the file list (last reviewed %s)", async (s) => {
    const out = await fetchDiff(octokit, pr, s);
    expect(out).toMatchObject({ incremental: false, unavailable: ["src/huge.ts"] });
    const parsed = parseUnifiedDiff(out.text).files;
    expect(parsed.map((f) => [f.path, f.status, f.additions, f.deletions])).toEqual([
      ["src/a.ts", "modified", 1, 1],
      ["src/new.ts", "added", 1, 0],
      ["src/gone.ts", "removed", 0, 0],
      ["src/to b/é.ts", "renamed", 1, 0],
    ]);
    expect(parsed[3]?.previousPath).toBe("src/from.ts");
    expect([...(parsed[3]?.commentableLines ?? [])]).toEqual([1, 2]);
  });
});

describe("fetchRepoFileAtRef / fetchPullRequest", () => {
  const mk = (impl: () => unknown) =>
    asOctokit({ rest: { repos: { getContent: async () => impl() } } });
  const fail = (status: number, msg: string) => () => {
    throw Object.assign(new Error(msg), { status });
  };

  it("decodes base64, returns null on 404 and directories, rethrows others", async () => {
    const b64 = Buffer.from("hello\n").toString("base64");
    const read = (o: Octokit) => fetchRepoFileAtRef(o, "o", "r", "p", "ref");
    expect(await read(mk(() => ({ data: { type: "file", content: b64 } })))).toBe("hello\n");
    expect(await read(mk(() => ({ data: [] })))).toBeNull();
    expect(await read(mk(fail(404, "nf")))).toBeNull();
    await expect(read(mk(fail(500, "boom")))).rejects.toThrow("boom");
  });

  it("maps pull request fields", async () => {
    const octokit = asOctokit({
      rest: {
        pulls: {
          get: async () => ({
            data: {
              title: "T",
              body: null,
              user: { login: "me" },
              base: { sha: "b1", repo: { full_name: "o/r" } },
              head: { sha: "h1", repo: { full_name: "fork/r" } },
              draft: true,
              labels: [{ name: "skip-review" }],
            },
          }),
        },
      },
    });
    expect(await fetchPullRequest(octokit, "o", "r", 7)).toEqual({
      owner: "o",
      repo: "r",
      number: 7,
      title: "T",
      body: "",
      author: "me",
      baseSha: "b1",
      headSha: "h1",
      draft: true,
      fromFork: true,
      labels: ["skip-review"],
    });
  });
});
