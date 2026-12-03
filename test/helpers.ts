import type {
  AgentResult,
  Config,
  DiffFile,
  Finding,
  ParsedDiff,
  PullRequestInfo,
  ReviewContext,
} from "../src/types.js";
import { ConfigSchema } from "../src/types.js";

export const cfg = (over: Record<string, unknown> = {}): Config => ConfigSchema.parse({ ...over });

export function file(path: string, lines: number[], extra: Partial<DiffFile> = {}): DiffFile {
  return {
    path,
    status: "modified",
    additions: lines.length,
    deletions: 0,
    binary: false,
    hunks: [],
    commentableLines: new Set(lines),
    addedLines: new Set(lines),
    ...extra,
  };
}

export const diffOf = (...files: DiffFile[]): ParsedDiff => ({ files });

export const finding = (over: Partial<Finding> = {}): Finding => ({
  path: "src/a.ts",
  line: 5,
  severity: "high",
  category: "bug",
  title: "Null deref on empty list",
  failure_scenario: "items=[] -> items[0].id throws",
  confidence: "confirmed",
  ...over,
});

export const pr: PullRequestInfo = {
  owner: "o",
  repo: "r",
  number: 7,
  title: "t",
  body: "",
  author: "me",
  baseSha: "b".repeat(40),
  headSha: "abcdef1234567890abcdef1234567890abcdef12",
  draft: false,
  fromFork: false,
  labels: [],
};

export const ctxOf = (over: Partial<ReviewContext> = {}): ReviewContext => ({
  pr,
  diff: diffOf(file("src/a.ts", [1, 2, 3, 4, 5])),
  incremental: false,
  lastReviewedSha: null,
  existingComments: [],
  skippedFiles: [],
  ...over,
});

export const resultOf = (over: Partial<AgentResult> = {}): AgentResult => ({
  findings: [],
  summary: "Looks mostly fine.",
  status: "complete",
  usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 12 },
  estimatedCostUsd: 0.4321,
  durationMs: 45_400,
  model: "claude-opus-5-5",
  ...over,
});
