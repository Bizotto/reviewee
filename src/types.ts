/**
 * Shared contracts between modules. Every module imports its types from here
 * so the GitHub side (diff/context/publish) and the agent side (tools/run)
 * can be built independently.
 */
import { z } from "zod";

// ---------------------------------------------------------------------------
// Config (.review-agent.yml + action inputs)
// ---------------------------------------------------------------------------

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export const SeveritySchema = z.enum(SEVERITIES);
export type Severity = z.infer<typeof SeveritySchema>;

/** Lower index = more severe. */
export function severityRank(s: Severity): number {
  return SEVERITIES.indexOf(s);
}

/** True when `s` is at least as severe as `threshold`. */
export function atLeast(s: Severity, threshold: Severity): boolean {
  return severityRank(s) <= severityRank(threshold);
}

export const LanguageSchema = z.enum(["pt-BR", "en"]);
export type Language = z.infer<typeof LanguageSchema>;

export const EffortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);
export type Effort = z.infer<typeof EffortSchema>;

export const ConfigSchema = z
  .object({
    model: z.string().min(1).default("claude-opus-5-5"),
    effort: EffortSchema.default("high"),
    language: LanguageSchema.default("pt-BR"),
    max_findings: z.number().int().min(1).max(50).default(10),
    /** Findings below this severity are dropped. */
    min_severity: SeveritySchema.default("medium"),
    /** Extra globs to skip, on top of the built-in defaults. */
    ignore: z.array(z.string()).default([]),
    /** Above this many changed lines, only the riskiest files are reviewed. */
    max_diff_lines: z.number().int().min(100).default(3000),
    /** Max API requests in the agent loop. */
    max_turns: z.number().int().min(5).max(200).default(40),
    /** Post nothing when there are no findings. */
    quiet_when_clean: z.boolean().default(false),
    /**
     * What to do when a finding at or above `gate.min_severity` is posted:
     * - off:  nothing beyond the review comments
     * - warn: emit a GitHub warning annotation; the check stays green (default)
     * - fail: mark the check as failed (can block merge via branch protection)
     */
    gate: z
      .object({
        mode: z.enum(["off", "warn", "fail"]).default("warn"),
        min_severity: SeveritySchema.default("high"),
      })
      .prefault({}),
    /** Free-form, repo-specific review instructions. */
    instructions: z.string().default(""),
  })
  .strict();

export type Config = z.infer<typeof ConfigSchema>;

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------

export const CATEGORIES = [
  "bug",
  "security",
  "performance",
  "concurrency",
  "api-misuse",
  "data-loss",
] as const;

/** Input schema of the `report_finding` tool. Keep it flat and strict. */
export const FindingSchema = z
  .object({
    path: z.string().min(1).describe("Repo-relative path of the changed file"),
    line: z
      .number()
      .int()
      .min(1)
      .describe(
        "Line number in the NEW version of the file; must be an added or context line of the diff",
      ),
    severity: SeveritySchema,
    category: z.enum(CATEGORIES),
    title: z.string().min(1).max(120).describe("One-line statement of the defect"),
    failure_scenario: z
      .string()
      .min(1)
      .describe("Concrete inputs/state that lead to the wrong behavior, and what goes wrong"),
    suggestion: z
      .string()
      .optional()
      .describe("Optional replacement code for exactly the reported line(s); no prose, no fences"),
    confidence: z.enum(["confirmed", "likely"]),
  })
  .strict();

export type Finding = z.infer<typeof FindingSchema>;

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

export type FileStatus = "added" | "modified" | "removed" | "renamed";

export interface DiffHunk {
  /** Raw hunk text including the @@ header. */
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Raw lines of the hunk body, each prefixed with "+", "-" or " ". */
  lines: string[];
}

export interface DiffFile {
  path: string;
  /** Present for renames. */
  previousPath?: string;
  status: FileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  hunks: DiffHunk[];
  /** NEW-side line numbers that GitHub accepts a RIGHT-side review comment on (added + context lines). */
  commentableLines: Set<number>;
  /** NEW-side line numbers that were added ("+"). Subset of commentableLines. */
  addedLines: Set<number>;
}

export interface ParsedDiff {
  files: DiffFile[];
}

// ---------------------------------------------------------------------------
// PR context
// ---------------------------------------------------------------------------

export interface PullRequestInfo {
  owner: string;
  repo: string;
  number: number;
  title: string;
  body: string;
  author: string;
  baseSha: string;
  headSha: string;
  draft: boolean;
  /** True when the head repo differs from the base repo. */
  fromFork: boolean;
  labels: string[];
}

/** A review comment previously posted by this bot. */
export interface ExistingBotComment {
  id: number;
  path: string;
  line: number | null;
  fingerprint: string;
}

export interface ReviewContext {
  pr: PullRequestInfo;
  /** Diff actually under review (full PR diff, or incremental delta). */
  diff: ParsedDiff;
  /** True when `diff` is the delta since `lastReviewedSha`. */
  incremental: boolean;
  lastReviewedSha: string | null;
  existingComments: ExistingBotComment[];
  /** Files skipped by the filter, with reason. Shown in the summary. */
  skippedFiles: { path: string; reason: string }[];
}

// ---------------------------------------------------------------------------
// Agent result
// ---------------------------------------------------------------------------

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  requests: number;
}

export interface AgentResult {
  findings: Finding[];
  /** Model's closing summary text (2-4 lines). */
  summary: string;
  /** "complete", or why the run ended early. */
  status: "complete" | "max_turns" | "max_tokens" | "refusal" | "error";
  usage: UsageTotals;
  /** Estimated USD cost, from usage and the model's price table. */
  estimatedCostUsd: number;
  durationMs: number;
  model: string;
}

// ---------------------------------------------------------------------------
// Hidden markers in posted comments
// ---------------------------------------------------------------------------

export const MARKER_PREFIX = "review-agent";
/** `<!-- review-agent:fp=<hash> -->` on every inline comment. */
export const fingerprintMarker = (fp: string) => `<!-- ${MARKER_PREFIX}:fp=${fp} -->`;
/** `<!-- review-agent:sha=<sha> -->` on the review summary body. */
export const shaMarker = (sha: string) => `<!-- ${MARKER_PREFIX}:sha=${sha} -->`;
export const FINGERPRINT_RE = /<!-- review-agent:fp=([a-f0-9]+) -->/;
export const SHA_RE = /<!-- review-agent:sha=([a-f0-9]{7,40}) -->/;
