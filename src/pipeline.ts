/**
 * End-to-end review of one pull request. Shared by the Action entrypoint
 * (src/main.ts) and the local runner (src/scripts/review-local.ts).
 */

import { type RunReviewInput, runReview } from "./agent/run.js";
import { readTextFile, resolveInWorkspace } from "./agent/sandbox.js";
import { parseConfig } from "./config.js";
import { applyExceptions, type ExceptionResult } from "./exceptions.js";
import { filterDiff } from "./filter.js";
import { isGated, postProcess } from "./findings.js";
import {
  fetchBotState,
  fetchDiff,
  fetchPullRequest,
  fetchRepoFileAtRef,
  type Octokit,
} from "./github/context.js";
import { parseUnifiedDiff, restrictToPullRequest } from "./github/diff.js";
import { formatSummary, publishReview } from "./github/publish.js";
import { loadToolReports, selectForTriage } from "./tool-reports.js";
import { buildTriage, type TriageReport } from "./triage.js";
import type { AgentResult, Config, Finding, ReviewContext } from "./types.js";

export interface PipelineInput {
  octokit: Octokit;
  owner: string;
  repo: string;
  number: number;
  /** Checkout of the PR head the tools read from. */
  workspace: string;
  apiKey: string;
  configPath: string;
  overrides: { model?: string; effort?: string; max_findings?: number };
  // Glob, relative to the workspace, of tool reports to triage, e.g. reports/architecture/**/*.json
  toolReports?: string;
  /** Build everything but post nothing; the summary is returned instead. */
  dryRun?: boolean;
  log: (msg: string) => void;
  signal?: AbortSignal;
  /** Injected Anthropic client (tests). */
  client?: RunReviewInput["client"];
}

export type PipelineOutcome =
  | { kind: "skipped"; reason: string }
  | {
      kind: "reviewed";
      cfg: Config;
      result: AgentResult;
      inline: Finding[];
      summaryOnly: Finding[];
      dropped: { finding: Finding; reason: string }[];
      exceptions: ExceptionResult;
      triage: TriageReport;
      /** Findings at or above the gate threshold, or confirmed violations of blocking rules. */
      gated: Finding[];
      reviewUrl: string | null;
      postedInline: number;
      summaryMarkdown: string;
    };

const SKIP_LABEL = "skip-review";

export async function reviewPullRequest(input: PipelineInput): Promise<PipelineOutcome> {
  const { octokit, owner, repo, number, log } = input;

  const pr = await fetchPullRequest(octokit, owner, repo, number);
  if (pr.draft) return { kind: "skipped", reason: "pull request is a draft" };
  if (pr.labels.includes(SKIP_LABEL)) {
    return { kind: "skipped", reason: `label "${SKIP_LABEL}" is set` };
  }

  // Config and repo instructions come from the BASE commit so a PR cannot
  // rewrite the reviewer's own rules.
  const configText = await fetchRepoFileAtRef(octokit, owner, repo, input.configPath, pr.baseSha);
  const cfg = parseConfig(configText, input.overrides);
  const reviewMd = await fetchRepoFileAtRef(octokit, owner, repo, "REVIEW.md", pr.baseSha);
  const repoInstructions = [cfg.instructions.trim(), reviewMd?.trim() ?? ""]
    .filter(Boolean)
    .join("\n\n");

  const botState = await fetchBotState(octokit, pr);
  const { text, incremental } = await fetchDiff(octokit, pr, botState.lastReviewedSha);
  if (!text.trim()) {
    return { kind: "skipped", reason: "no new changes since the last review" };
  }

  let parsed = parseUnifiedDiff(text);
  if (incremental) {
    const full = await fetchDiff(octokit, pr, null);
    parsed = restrictToPullRequest(parsed, parseUnifiedDiff(full.text));
    if (parsed.files.length === 0) {
      return { kind: "skipped", reason: "new commits only bring in changes from the base branch" };
    }
  }
  const { diff, skipped } = filterDiff(parsed, cfg);
  let reports: Awaited<ReturnType<typeof loadToolReports>> = { findings: [], errors: [] };
  if (input.toolReports) {
    reports = await loadToolReports(input.workspace, input.toolReports);
    for (const e of reports.errors) log(`Could not read tool report ${e.file}: ${e.error}`);
  }
  const { selected: toolFindings, skipped: toolSkipped } = selectForTriage(
    reports.findings,
    diff,
    cfg,
  );
  if (input.toolReports) {
    log(`Tool findings: ${reports.findings.length} loaded, ${toolFindings.length} to triage`);
  }

  const ctx: ReviewContext = {
    pr,
    diff,
    toolFindings,
    incremental,
    lastReviewedSha: incremental ? botState.lastReviewedSha : null,
    existingComments: botState.existingComments,
    skippedFiles: skipped,
  };
  log(
    `Reviewing ${diff.files.length} file(s)${incremental ? " (incremental)" : ""}, ` +
      `${skipped.length} skipped, model ${cfg.model}, effort ${cfg.effort}`,
  );
  if (diff.files.length === 0) {
    return { kind: "skipped", reason: "every changed file was filtered out" };
  }

  const result = await runReview({
    ctx,
    cfg,
    workspace: input.workspace,
    apiKey: input.apiKey,
    repoInstructions,
    log,
    signal: input.signal,
    client: input.client,
  });
  log(
    `Agent finished: status=${result.status}, ${result.findings.length} raw finding(s), ` +
      `${result.usage.requests} request(s), ~$${result.estimatedCostUsd.toFixed(2)}`,
  );

  // Exceptions first, so suppressed findings don't take max_findings slots.
  const sources = await readSources(input.workspace, result.findings);
  const exceptions = applyExceptions(result.findings, cfg, diff, sources);
  for (const x of exceptions.suppressed) {
    log(`Suppressed ${x.finding.path}:${x.finding.line} by exception at line ${x.directiveLine}`);
  }
  const { inline, summaryOnly, dropped } = postProcess(exceptions.kept, ctx, cfg);
  for (const d of dropped) log(`Dropped ${d.finding.path}:${d.finding.line} (${d.reason})`);
  const gated = [...inline, ...summaryOnly].filter((f) => isGated(f, cfg));
  const triage = buildTriage({
    selected: toolFindings,
    verdicts: result.triage ?? [],
    diff,
    existingComments: ctx.existingComments,
    notTriaged: toolSkipped.filter((s) => s.reason === "over max_findings").length,
    reportErrors: reports.errors,
  });

  const reviewedFiles = diff.files.length;
  const summaryMarkdown = formatSummary({
    result,
    ctx,
    inline,
    summaryOnly,
    reviewedFiles,
    lang: cfg.language,
    exceptions,
    triage,
  });

  // A failed run with nothing to show would only add noise to the PR.
  const nothingToShow =
    result.status === "error" &&
    inline.length + summaryOnly.length === 0 &&
    (result.triage ?? []).length === 0;
  if (input.dryRun || nothingToShow) {
    return {
      kind: "reviewed",
      cfg,
      result,
      inline,
      summaryOnly,
      dropped,
      exceptions,
      triage,
      gated,
      reviewUrl: null,
      postedInline: 0,
      summaryMarkdown,
    };
  }

  const { url, postedInline } = await publishReview(octokit, {
    ctx,
    inline,
    summaryOnly,
    result,
    cfg,
    reviewedFiles,
    exceptions,
    triage,
  });
  return {
    kind: "reviewed",
    cfg,
    result,
    inline,
    summaryOnly,
    dropped,
    exceptions,
    triage,
    gated,
    reviewUrl: url,
    postedInline,
    summaryMarkdown,
  };
}

/** Head-version lines of each file that has a finding, read through the workspace sandbox. */
async function readSources(workspace: string, findings: Finding[]): Promise<Map<string, string[]>> {
  const sources = new Map<string, string[]>();
  for (const p of new Set(findings.map((f) => f.path))) {
    try {
      const text = await readTextFile(await resolveInWorkspace(workspace, p));
      sources.set(p, text.split(/\r?\n/));
    } catch {
      // Unreadable or blocked file: its findings simply can't be suppressed.
    }
  }
  return sources;
}
