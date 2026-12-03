import { fingerprint } from "../findings.js";
import { messages } from "../i18n.js";
import {
  type AgentResult,
  type Config,
  type Finding,
  fingerprintMarker,
  type Language,
  MARKER_PREFIX,
  type ReviewContext,
  SEVERITIES,
  shaMarker,
} from "../types.js";
import type { Octokit } from "./context.js";

/** Model-written text must not be able to forge our hidden markers. */
function stripMarkers(text: string): string {
  return text.replaceAll(new RegExp(`<!--\\s*${MARKER_PREFIX}`, "g"), "<!-- _");
}

function sanitize(text: string): string {
  return (
    stripMarkers(text)
      // Don't let model text ping people or teams (@user, @org/team).
      .replace(/(^|[^\w`])@(?=[A-Za-z0-9])/g, "$1@\u200b")
  );
}

export function formatInlineComment(f: Finding, lang: Language): string {
  const m = messages[lang];
  const likely = f.confidence === "likely" ? ` · ${m.likely}` : "";
  const parts = [
    `**[${m.severity[f.severity]}] ${m.category[f.category]}${likely}** ${sanitize(f.title)}`,
    `**${m.failureScenario}:** ${sanitize(f.failure_scenario)}`,
  ];
  if (f.suggestion?.trim()) {
    const longest = Math.max(0, ...(f.suggestion.match(/`+/g) ?? []).map((s) => s.length));
    const fence = "`".repeat(Math.max(3, longest + 1));
    // Code inside a fence never pings anyone; only strip forged markers so decorators stay intact.
    parts.push(`${fence}suggestion\n${stripMarkers(f.suggestion)}\n${fence}`);
  }
  parts.push(fingerprintMarker(fingerprint(f)));
  return parts.join("\n\n");
}

export function formatSummary(args: {
  result: AgentResult;
  ctx: ReviewContext;
  inline: Finding[];
  summaryOnly: Finding[];
  reviewedFiles: number;
  lang: Language;
}): string {
  const { result, ctx, inline, summaryOnly, reviewedFiles, lang } = args;
  const m = messages[lang];
  const all = [...inline, ...summaryOnly];
  const out: string[] = [`## ${m.title}`];

  if (result.status !== "complete") out.push(`> ⚠️ ${m.partialWarning[result.status]}`);
  if (result.summary.trim()) out.push(sanitize(result.summary.trim()));

  if (all.length === 0) {
    out.push(m.noIssues(reviewedFiles));
  } else {
    const counts = SEVERITIES.map((s) => [s, all.filter((f) => f.severity === s).length] as const)
      .filter(([, n]) => n > 0)
      .map(([s, n]) => `${n} ${m.severity[s]}`);
    out.push(`**${m.foundCount(all.length)}** (${counts.join(", ")})`);
  }

  if (summaryOnly.length > 0) {
    const items = summaryOnly.map(
      (f) =>
        `- \`${f.path}:${f.line}\` — [${m.severity[f.severity]}] ${sanitize(f.title)}\n  ${m.failureScenario}: ${sanitize(f.failure_scenario)}`,
    );
    out.push(`### ${m.outsideDiffHeading}\n\n${items.join("\n")}`);
  }

  if (ctx.incremental && ctx.lastReviewedSha) {
    out.push(`_${m.incrementalNote(ctx.lastReviewedSha.slice(0, 7))}_`);
  }

  if (ctx.skippedFiles.length > 0) {
    const items = ctx.skippedFiles.map((s) => `- \`${s.path}\` — ${s.reason}`);
    out.push(
      `<details>\n<summary>${m.skippedHeading(ctx.skippedFiles.length)}</summary>\n\n${items.join("\n")}\n\n</details>`,
    );
  }

  out.push(
    `<sub>${m.footer(result.model, result.usage.requests, result.estimatedCostUsd, result.durationMs / 1000)}</sub>`,
  );
  out.push(shaMarker(ctx.pr.headSha));
  return out.join("\n\n");
}

export async function publishReview(
  octokit: Octokit,
  args: {
    ctx: ReviewContext;
    inline: Finding[];
    summaryOnly: Finding[];
    result: AgentResult;
    cfg: Config;
    reviewedFiles: number;
  },
): Promise<{ url: string | null; postedInline: number }> {
  const { ctx, inline, summaryOnly, result, cfg, reviewedFiles } = args;
  const lang = cfg.language;
  if (
    inline.length + summaryOnly.length === 0 &&
    result.status === "complete" &&
    cfg.quiet_when_clean
  ) {
    return { url: null, postedInline: 0 };
  }

  const base = {
    owner: ctx.pr.owner,
    repo: ctx.pr.repo,
    pull_number: ctx.pr.number,
    commit_id: ctx.pr.headSha,
    event: "COMMENT" as const,
  };
  const body = formatSummary({ result, ctx, inline, summaryOnly, reviewedFiles, lang });
  const comments = inline.map((f) => ({
    path: f.path,
    line: f.line,
    side: "RIGHT" as const,
    body: formatInlineComment(f, lang),
  }));

  try {
    const { data } = await octokit.rest.pulls.createReview({ ...base, body, comments });
    return { url: data.html_url, postedInline: comments.length };
  } catch (err) {
    // 422: GitHub rejected at least one line. Retry once with everything in the body.
    if ((err as { status?: number }).status !== 422 || comments.length === 0) throw err;
    const fallbackBody = formatSummary({
      result,
      ctx,
      inline: [],
      summaryOnly: [...inline, ...summaryOnly],
      reviewedFiles,
      lang,
    });
    const { data } = await octokit.rest.pulls.createReview({ ...base, body: fallbackBody });
    return { url: data.html_url, postedInline: 0 };
  }
}
