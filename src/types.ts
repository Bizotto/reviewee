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

// ---------------------------------------------------------------------------
// Repository rules (.review-agent.yml `rules:`)
// ---------------------------------------------------------------------------

export const RULE_LEVELS = ["error", "warning", "info"] as const;
export const RuleLevelSchema = z.enum(RULE_LEVELS);
export type RuleLevel = z.infer<typeof RuleLevelSchema>;

/** Uppercase IDs (ARCH-DUP-001) can never collide with built-in category names (bug, security). */
export const RULE_ID_RE = /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*$/;

export const RuleSchema = z
  .object({
    id: z
      .string()
      .max(40)
      .regex(RULE_ID_RE, "must be uppercase letters, digits and dashes, e.g. ARCH-DUP-001"),
    enabled: z.boolean().default(true),
    /** Impact, set by the repository. The model's own severity is ignored for rule findings. */
    level: RuleLevelSchema.default("warning"),
    /** Whether a confirmed violation may fail the check (with gate.mode: fail). Independent of level. */
    blocking: z.boolean().default(false),
    /** Protected rules cannot be suppressed with a reviewee-ignore comment. */
    protected: z.boolean().default(false),
    description: z.string().trim().min(1),
    /** Situations that are NOT violations. */
    exclusions: z.array(z.string()).default([]),
    examples: z
      .object({
        valid: z.array(z.string()).default([]),
        invalid: z.array(z.string()).default([]),
      })
      .strict()
      .prefault({}),
  })
  .strict();

export type Rule = z.infer<typeof RuleSchema>;

/** Severity used for ordering and min_severity, derived from the repository's level. */
export const LEVEL_SEVERITY: Record<RuleLevel, Severity> = {
  error: "high",
  warning: "medium",
  info: "low",
};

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
    /** Triage of findings from deterministic tools (CI-force-arq JSON, SARIF). */
    tool_reports: z
      .object({
        /** Tool levels the agent triages. Errors are the tool's own gate and stay out by default. */
        triage: z.array(z.enum(["error", "warning", "info"])).default(["warning"]),
        /** Most tool findings triaged per review; the rest are listed as not triaged. */
        max_findings: z.number().int().min(1).max(100).default(20),
      })
      .strict()
      .prefault({}),
    /** Repository rules checked in addition to the built-in bug review. Opt-in. */
    rules: z
      .array(RuleSchema)
      .default([])
      .superRefine((rules, ctx) => {
        const seen = new Set<string>();
        rules.forEach((r, i) => {
          if (seen.has(r.id)) {
            ctx.addIssue({
              code: "custom",
              message: `duplicate rule id "${r.id}"`,
              path: [i, "id"],
            });
          }
          seen.add(r.id);
        });
      }),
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
  "architecture",
  "maintainability",
] as const;

/** Built-in categories that a reviewee-ignore comment can never suppress. */
export const PROTECTED_CATEGORIES: ReadonlySet<string> = new Set(["security", "data-loss"]);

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
    rule_id: z
      .string()
      .optional()
      .describe(
        "ID of the repository rule this violates, exactly as listed; omit for defects found by the built-in review",
      ),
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
  /** Line in the current head, or null once the commented code changed (outdated). */
  line: number | null;
  fingerprint: string;
  /** What the comment reported. Absent on comments posted before v1.3 and on tool triage. */
  meta?: CommentMeta;
  title?: string;
  url?: string;
  /** Someone resolved the review thread. */
  resolved?: boolean;
}

export interface CommentMeta {
  /** Rule id, or built-in category. */
  target: string;
  severity: Severity;
  /** The finding entered the gate when it was posted. */
  gated: boolean;
}

/** A gated finding that has no inline comment to track it, kept in the review summary. */
export interface StoredFinding {
  path: string;
  line: number;
  target: string;
  severity: Severity;
  title: string;
}

/** What a completed review leaves for the next one, next to the reviewed SHA. */
export interface ReviewState {
  /** Files left out by max_diff_lines; still to be reviewed. */
  pending: string[];
  openGate: StoredFinding[];
}

// ---------------------------------------------------------------------------
// Tool findings (deterministic tools whose results the agent triages)
// ---------------------------------------------------------------------------

export type ToolLevel = "error" | "warning" | "info";

export interface ToolLocation {
  path: string;
  startLine?: number;
  endLine?: number;
}

/** A finding from a deterministic tool, normalized from its report format. */
export interface ToolFinding {
  /** Stable id from the tool (fingerprint), or a hash of its fields. */
  id: string;
  /** e.g. "ci-force-arq/duplication" or a SARIF driver name. */
  tool: string;
  ruleId: string;
  level: ToolLevel;
  location: ToolLocation;
  message: string;
  hint?: string;
  /** Other places involved, e.g. the other copies of a duplicated block. */
  related: ToolLocation[];
}

export const VERDICTS = ["confirmed", "false_positive", "uncertain", "accepted"] as const;
export type Verdict = (typeof VERDICTS)[number];

/** Input schema of the `classify_tool_finding` tool. */
export const TriageSchema = z
  .object({
    id: z.string().min(1).describe("The tool finding id, exactly as listed"),
    verdict: z
      .enum(VERDICTS)
      .describe(
        "confirmed: a real problem; false_positive: the tool matched something that is not a problem; uncertain: the code does not settle it; accepted: deliberate and justified in the code or docs",
      ),
    reason: z.string().min(1).describe("One or two sentences citing what in the code decided it"),
  })
  .strict();

export type Triage = z.infer<typeof TriageSchema>;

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
  /** Tool findings selected for triage. Absent or empty when no reports were given. */
  toolFindings?: ToolFinding[];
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
  status:
    | "complete"
    | "max_turns"
    | "max_tokens"
    | "context_window"
    | "refusal"
    | "interrupted"
    | "error";
  usage: UsageTotals;
  /** Estimated USD cost, from usage and the model's price table. */
  estimatedCostUsd: number;
  /** False when the model has no known price, so the estimate uses another model's. */
  costKnown?: boolean;
  durationMs: number;
  model: string;
  /** Verdicts on ctx.toolFindings, one per classified finding. */
  triage?: Triage[];
}

// ---------------------------------------------------------------------------
// Hidden markers in posted comments
// ---------------------------------------------------------------------------

export const MARKER_PREFIX = "review-agent";
/** `<!-- review-agent:fp=<hash> -->` on every inline comment. */
export const fingerprintMarker = (fp: string) => `<!-- ${MARKER_PREFIX}:fp=${fp} -->`;
/** `<!-- review-agent:sha=<sha> -->` on the review summary body. */
export const shaMarker = (sha: string) => `<!-- ${MARKER_PREFIX}:sha=${sha} -->`;
/** `<!-- review-agent:meta=<target>:<severity>:<gate|open> -->` on inline comments of findings. */
export const metaMarker = (m: CommentMeta) =>
  `<!-- ${MARKER_PREFIX}:meta=${m.target}:${m.severity}:${m.gated ? "gate" : "open"} -->`;
/** `<!-- review-agent:state=<encoded json> -->` on the review summary body, before the SHA. */
export const stateMarker = (s: ReviewState) =>
  `<!-- ${MARKER_PREFIX}:state=${encodeURIComponent(JSON.stringify(s)).replaceAll("-", "%2D")} -->`;
export const META_RE =
  /<!-- review-agent:meta=([A-Za-z0-9-]+):(critical|high|medium|low):(gate|open) -->/;
export const STATE_RE = /<!-- review-agent:state=([^\s>]+) -->/;
export const FINGERPRINT_RE = /<!-- review-agent:fp=([a-f0-9]+) -->/;
export const SHA_RE = /<!-- review-agent:sha=([a-f0-9]{7,40}) -->/;
