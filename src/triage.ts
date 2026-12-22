/**
 * Turns the agent's verdicts on tool findings into what the review shows.
 * Triage is advisory: it never enters the gate. The tool that produced a finding keeps its
 * own gate, and a verdict here can neither block nor unblock a merge.
 */
import { createHash } from "node:crypto";
import type {
  ExistingBotComment,
  ParsedDiff,
  ToolFinding,
  ToolLocation,
  Triage,
  Verdict,
} from "./types.js";

export interface TriageRow {
  finding: ToolFinding;
  verdict: Verdict | "unclassified";
  reason: string;
}

export interface TriageReport {
  rows: TriageRow[];
  /** Confirmed findings that get an inline comment, with the line to put it on. */
  inline: { row: TriageRow; line: number }[];
  /** Findings selected but left out (over tool_reports.max_findings). */
  notTriaged: number;
  /** Report files that could not be read. */
  reportErrors: { file: string; error: string }[];
}

export const EMPTY_TRIAGE: TriageReport = { rows: [], inline: [], notTriaged: 0, reportErrors: [] };

/** Marker fingerprint of a tool finding's inline comment; stable across pushes. */
export function toolFingerprint(f: Pick<ToolFinding, "ruleId" | "id">): string {
  return createHash("sha256")
    .update(`tool-finding\n${f.ruleId}\n${f.id}`)
    .digest("hex")
    .slice(0, 16);
}

/** First line of the location range that GitHub accepts a comment on. */
function commentLine(loc: ToolLocation, diff: ParsedDiff): number | undefined {
  const file = diff.files.find((f) => f.path === loc.path);
  if (!file || !loc.startLine) return undefined;
  const end = Math.max(loc.endLine ?? loc.startLine, loc.startLine);
  for (let n = loc.startLine; n <= end; n++) if (file.commentableLines.has(n)) return n;
  return undefined;
}

export function buildTriage(args: {
  selected: ToolFinding[];
  verdicts: Triage[];
  diff: ParsedDiff;
  existingComments: ExistingBotComment[];
  notTriaged?: number;
  reportErrors?: { file: string; error: string }[];
}): TriageReport {
  const byId = new Map(args.verdicts.map((v) => [v.id, v]));
  const posted = new Set(args.existingComments.map((c) => c.fingerprint));
  const rows: TriageRow[] = args.selected.map((finding) => {
    const v = byId.get(finding.id);
    return { finding, verdict: v?.verdict ?? "unclassified", reason: v?.reason ?? "" };
  });
  const inline: TriageReport["inline"] = [];
  for (const row of rows) {
    if (row.verdict !== "confirmed" || posted.has(toolFingerprint(row.finding))) continue;
    const line = commentLine(row.finding.location, args.diff);
    if (line) inline.push({ row, line });
  }
  return {
    rows,
    inline,
    notTriaged: args.notTriaged ?? 0,
    reportErrors: args.reportErrors ?? [],
  };
}
