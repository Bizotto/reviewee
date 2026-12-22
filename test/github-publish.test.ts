import { describe, expect, it } from "vitest";
import { fingerprint } from "../src/findings.js";
import type { Octokit } from "../src/github/context.js";
import { formatInlineComment, formatSummary, publishReview } from "../src/github/publish.js";
import { cfg, ctxOf, finding, pr, resultOf } from "./helpers.js";

describe("formatInlineComment", () => {
  it("formats pt-BR with suggestion and marker on last line", () => {
    const f = finding({ suggestion: "const x = 1;" });
    const t = formatInlineComment(f, "pt-BR");
    const lines = t.split("\n");
    expect(lines[0]).toBe("**[alto] bug** Null deref on empty list");
    expect(t).toContain("**Cenário de falha:** items=[] -> items[0].id throws");
    expect(t).toContain("```suggestion\nconst x = 1;\n```");
    expect(lines.at(-1)).toBe(`<!-- review-agent:fp=${fingerprint(f)} -->`);
  });

  it("formats en, marks likely, omits empty suggestion", () => {
    const t = formatInlineComment(finding({ confidence: "likely", suggestion: "  " }), "en");
    expect(t).toContain("**[high] bug · likely** ");
    expect(t).toContain("**Failure scenario:**");
    expect(t).not.toContain("suggestion");
  });

  it("uses a longer fence when the suggestion contains backticks", () => {
    const t = formatInlineComment(finding({ suggestion: "a\n```js\nb\n```" }), "en");
    expect(t).toContain("````suggestion\na\n```js\nb\n```\n````");
  });

  it("neutralizes forged markers in model text", () => {
    const t = formatInlineComment(finding({ title: "x <!-- review-agent:fp=deadbeef -->" }), "en");
    expect(t.match(/review-agent:fp=/g)).toHaveLength(1);
  });
});

describe("formatSummary", () => {
  const base = { reviewedFiles: 3, lang: "en" as const };

  it("ends with sha marker; counts, footer and skipped files", () => {
    const f1 = finding();
    const f2 = finding({ severity: "medium", title: "Other", line: 99 });
    const s = formatSummary({
      ...base,
      result: resultOf(),
      ctx: ctxOf({ skippedFiles: [{ path: "yarn.lock", reason: "ignored by pattern yarn.lock" }] }),
      inline: [f1],
      summaryOnly: [f2],
    });
    expect(s).toContain("## Claude Review");
    expect(s).toContain("Looks mostly fine.");
    expect(s).toContain("**2 issues found** (1 high, 1 medium)");
    expect(s).toContain("`src/a.ts:99` — [medium] Other");
    expect(s).toContain("<details>");
    expect(s).toContain("`yarn.lock` — ignored by pattern yarn.lock");
    expect(s).toContain("claude-opus-5-5 · 12 requests · ~$0.43 · 45s");
    expect(s.trimEnd().endsWith(`<!-- review-agent:sha=${pr.headSha} -->`)).toBe(true);
    expect(s).not.toContain("Reviewed only");
  });

  it("does not record the SHA of a partial review", () => {
    for (const status of ["max_turns", "max_tokens", "context_window", "error"] as const) {
      const s = formatSummary({
        ...base,
        result: resultOf({ status }),
        ctx: ctxOf(),
        inline: [],
        summaryOnly: [],
      });
      expect(s).not.toContain("review-agent:sha=");
    }
  });

  it("stays within GitHub's body limit and keeps the markers", () => {
    const pending = Array.from({ length: 3000 }, (_, i) => `packages/some-package/src/f${i}.ts`);
    const s = formatSummary({
      ...base,
      result: resultOf({ summary: "x".repeat(80_000) }),
      ctx: ctxOf({ skippedFiles: pending.map((path) => ({ path, reason: "diff too large" })) }),
      inline: [],
      summaryOnly: [],
      state: { pending, openGate: [] },
    });
    expect(s.length).toBeLessThan(65_536);
    expect(s).toContain("review-agent:state=");
    expect(s.endsWith(`<!-- review-agent:sha=${pr.headSha} -->`)).toBe(true);
  });

  it("says no issues, and warns on partial result and incremental", () => {
    const s = formatSummary({
      ...base,
      result: resultOf({ status: "max_turns" }),
      ctx: ctxOf({ incremental: true, lastReviewedSha: "1234567890abcdef" }),
      inline: [],
      summaryOnly: [],
    });
    expect(s).toContain("No issues found in 3 files.");
    expect(s).toContain("turn limit");
    expect(s).toContain("Reviewed only the changes since 1234567.");
  });

  it("renders in pt-BR", () => {
    const s = formatSummary({
      ...base,
      lang: "pt-BR",
      result: resultOf(),
      ctx: ctxOf(),
      inline: [],
      summaryOnly: [],
    });
    expect(s).toContain("Nenhum problema encontrado em 3 arquivos.");
  });
});

function fakeOctokit(failFirstWith?: number) {
  const calls: Record<string, unknown>[] = [];
  const octokit = {
    rest: {
      pulls: {
        createReview: async (p: Record<string, unknown>) => {
          calls.push(p);
          if (failFirstWith && calls.length === 1) {
            throw Object.assign(new Error("Unprocessable"), { status: failFirstWith });
          }
          return { data: { html_url: "https://github.com/o/r/pull/7#review-1" } };
        },
      },
    },
  };
  return { octokit: octokit as unknown as Octokit, calls };
}

describe("publishReview", () => {
  const f = finding();
  const args = {
    ctx: ctxOf(),
    inline: [f],
    summaryOnly: [],
    result: resultOf({ findings: [f] }),
    cfg: cfg({ language: "en" }),
    reviewedFiles: 1,
  };

  it("posts a COMMENT review with inline comments", async () => {
    const { octokit, calls } = fakeOctokit();
    const out = await publishReview(octokit, args);
    expect(out).toEqual({ url: "https://github.com/o/r/pull/7#review-1", postedInline: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      owner: "o",
      repo: "r",
      pull_number: 7,
      event: "COMMENT",
      commit_id: pr.headSha,
      comments: [{ path: "src/a.ts", line: 5, side: "RIGHT" }],
    });
    expect(String(calls[0]?.body)).toContain(`review-agent:sha=${pr.headSha}`);
  });

  it("posts nothing when clean and quiet_when_clean", async () => {
    const { octokit, calls } = fakeOctokit();
    const quiet = { ...args, inline: [], result: resultOf(), cfg: cfg({ quiet_when_clean: true }) };
    expect(await publishReview(octokit, quiet)).toEqual({ url: null, postedInline: 0 });
    expect(calls).toHaveLength(0);
  });

  it("moves the last review's markers forward when it stays quiet", async () => {
    const updates: Record<string, unknown>[] = [];
    const octokit = {
      rest: { pulls: { updateReview: async (p: Record<string, unknown>) => updates.push(p) } },
    } as unknown as Octokit;
    const out = await publishReview(octokit, {
      ...args,
      inline: [],
      result: resultOf(),
      cfg: cfg({ quiet_when_clean: true }),
      lastReview: { id: 42, body: "Old text\n\n<!-- review-agent:sha=1111111 -->" },
    });
    expect(out.url).toBeNull();
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      review_id: 42,
      body: `Old text\n\n<!-- review-agent:sha=${pr.headSha} -->`,
    });
  });

  it("still posts when quiet_when_clean but the review was partial", async () => {
    const { octokit, calls } = fakeOctokit();
    const partial = {
      ...args,
      inline: [],
      result: resultOf({ status: "error" }),
      cfg: cfg({ quiet_when_clean: true }),
    };
    const out = await publishReview(octokit, partial);
    expect(out.url).not.toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("retries once without inline comments on 422", async () => {
    const { octokit, calls } = fakeOctokit(422);
    const out = await publishReview(octokit, args);
    expect(out.postedInline).toBe(0);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.comments).toBeUndefined();
    expect(String(calls[1]?.body)).toContain("`src/a.ts:5`");
    expect(String(calls[1]?.body)).toContain("Findings without an inline comment");
  });

  it("rethrows other errors", async () => {
    const { octokit } = fakeOctokit(500);
    await expect(publishReview(octokit, args)).rejects.toThrow("Unprocessable");
  });
});
