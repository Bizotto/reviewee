/**
 * End-to-end review of one pull request. Shared by the Action entrypoint
 * (src/main.ts) and the local runner (src/scripts/review-local.ts).
 */

import { type RunReviewInput, runReview } from "./agent/run.js";
import { readTextFile, resolveInWorkspace } from "./agent/sandbox.js";
import { parseConfig } from "./config.js";
import { applyExceptions, type ExceptionResult } from "./exceptions.js";
import { filterDiff, TOO_LARGE } from "./filter.js";
import {
  ALREADY_REPORTED,
  type DroppedFinding,
  isGated,
  OVER_LIMIT,
  postProcess,
} from "./findings.js";
import { findOpenGate, type OpenFinding, toStored } from "./gate.js";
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
import type {
  AgentResult,
  Config,
  Finding,
  ParsedDiff,
  ReviewContext,
  ReviewState,
} from "./types.js";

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
  | {
      kind: "skipped";
      reason: string;
      /** Set when the PR was already reviewed: earlier gated findings still decide the check. */
      cfg?: Config;
      openGate?: OpenFinding[];
    }
  | {
      kind: "reviewed";
      cfg: Config;
      result: AgentResult;
      inline: Finding[];
      summaryOnly: Finding[];
      dropped: DroppedFinding[];
      exceptions: ExceptionResult;
      triage: TriageReport;
      /** Findings at or above the gate threshold, or confirmed violations of blocking rules. */
      gated: Finding[];
      /** Gated findings of earlier reviews that are still open. */
      openGate: OpenFinding[];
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
  if (botState.threadsError) {
    log(`Could not read resolved threads, counting all as open: ${botState.threadsError}`);
  }
  const fetched = await fetchDiff(octokit, pr, botState.lastReviewedSha);
  const { incremental } = fetched;
  let parsed = parseUnifiedDiff(fetched.text);

  const touched = new Set(parsed.files.flatMap((f) => [f.path, f.previousPath ?? f.path]));
  const openGate = await findOpenGate({
    bot: botState,
    cfg,
    touched: incremental ? touched : "all",
    readSources: (paths) => readSources(input.workspace, paths),
  });
  const skip = (reason: string): PipelineOutcome => ({ kind: "skipped", reason, cfg, openGate });

  // Files the last review left out for size are reviewed now, in full.
  const pending = new Set(incremental ? botState.state?.pending : []);
  if (!fetched.text.trim() && pending.size === 0 && !fetched.unavailable?.length) {
    return skip("no new changes since the last review");
  }

  let unavailable = fetched.unavailable ?? [];
  let fullDiff: ParsedDiff = parsed;
  if (incremental) {
    const full = await fetchDiff(octokit, pr, null);
    fullDiff = parseUnifiedDiff(full.text);
    unavailable = (full.unavailable ?? []).filter((p) => touched.has(p));
    const delta = restrictToPullRequest(parsed, fullDiff);
    parsed = {
      files: [
        ...delta.files.filter((f) => !pending.has(f.path)),
        ...fullDiff.files.filter((f) => pending.has(f.path)),
      ],
    };
    if (parsed.files.length === 0 && unavailable.length === 0) {
      return skip("new commits only bring in changes from the base branch");
    }
  }
  const { diff, skipped } = filterDiff(parsed, cfg);
  for (const path of unavailable) {
    skipped.push({ path, reason: "GitHub sent no diff (binary or too large)" });
  }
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
    return skip("every changed file was filtered out");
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
      `${result.usage.requests} request(s), ${result.costKnown === false ? "unknown cost" : `~$${result.estimatedCostUsd.toFixed(2)}`}`,
  );

  // Exceptions first, so suppressed findings don't take max_findings slots.
  const sources = await readSources(
    input.workspace,
    result.findings.map((f) => f.path),
  );
  const exceptions = applyExceptions(result.findings, cfg, fullDiff, sources);
  for (const x of exceptions.suppressed) {
    log(`Suppressed ${x.finding.path}:${x.finding.line} by exception at line ${x.directiveLine}`);
  }
  const { inline, summaryOnly, dropped } = postProcess(exceptions.kept, ctx, cfg);
  for (const d of dropped) log(`Dropped ${d.finding.path}:${d.finding.line} (${d.reason})`);

  // Repeats of a comment that is not tracked as gated (posted by an older version, or before the
  // config changed) still count, unless someone resolved the thread.
  const tracked = new Set(openGate.map((o) => o.commentId));
  const untracked = dropped
    .filter((d) => d.existing && !d.existing.resolved && !tracked.has(d.existing.id))
    .map((d) => d.finding)
    .filter((f) => isGated(f, cfg));
  const gated = [...[...inline, ...summaryOnly].filter((f) => isGated(f, cfg)), ...untracked];
  const state: ReviewState = {
    pending: skipped.filter((s) => s.reason === TOO_LARGE).map((s) => s.path),
    openGate: [
      ...openGate.filter((o) => o.commentId === undefined).map((o) => o.finding),
      ...summaryOnly.filter((f) => isGated(f, cfg)),
      ...untracked,
    ].map(toStored),
  };
  const countDropped = (reason: string) => dropped.filter((d) => d.reason === reason).length;
  const triage = buildTriage({
    selected: toolFindings,
    verdicts: result.triage ?? [],
    diff,
    existingComments: ctx.existingComments,
    notTriaged: toolSkipped.filter((s) => s.reason === "over max_findings").length,
    reportErrors: reports.errors,
  });

  const summaryArgs = {
    result,
    ctx,
    inline,
    summaryOnly,
    reviewedFiles: diff.files.length,
    exceptions,
    triage,
    openGate,
    repeated: countDropped(ALREADY_REPORTED),
    overLimit: countDropped(OVER_LIMIT),
    state,
  };
  const reviewed = {
    kind: "reviewed" as const,
    cfg,
    result,
    inline,
    summaryOnly,
    dropped,
    exceptions,
    triage,
    gated,
    openGate,
    summaryMarkdown: formatSummary({ ...summaryArgs, lang: cfg.language }),
  };

  // A failed run with nothing to show would only add noise to the PR.
  const nothingToShow =
    result.status === "error" &&
    inline.length + summaryOnly.length === 0 &&
    (result.triage ?? []).length === 0;
  if (input.dryRun || nothingToShow) return { ...reviewed, reviewUrl: null, postedInline: 0 };

  const { url, postedInline } = await publishReview(octokit, {
    ...summaryArgs,
    cfg,
    lastReview: botState.lastReview,
    log,
  });
  return { ...reviewed, reviewUrl: url, postedInline };
}

/** Head-version lines of each file that has a finding, read through the workspace sandbox. */
async function readSources(workspace: string, paths: string[]): Promise<Map<string, string[]>> {
  const sources = new Map<string, string[]>();
  for (const p of new Set(paths)) {
    try {
      const text = await readTextFile(await resolveInWorkspace(workspace, p));
      sources.set(p, text.split(/\r?\n/));
    } catch {
      // Unreadable or blocked file: its findings simply can't be suppressed.
    }
  }
  return sources;
}
