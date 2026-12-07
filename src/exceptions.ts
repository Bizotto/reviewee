/**
 * Justified exceptions: a `reviewee-ignore <ID> -- <reason>` comment suppresses a finding.
 *
 * Processed deterministically after the model finishes, never by the model itself, so a
 * comment in the code can't talk the agent out of a finding. Rules:
 * - the directive sits on the finding's line (trailing comment) or in the contiguous block
 *   of comment lines right above it (up to MAX_BLOCK lines); the reason may continue on the
 *   following comment lines;
 * - `<ID>` is a repository rule id (ARCH-DUP-001) or a built-in category (bug, performance);
 * - the reason is mandatory (at least MIN_REASON characters), otherwise the finding stays;
 * - protected rules and the security / data-loss categories can't be suppressed;
 * - every suppression is listed in the review summary, flagged when the directive itself was
 *   added by this PR, so a human reviewer sees it.
 */
import { enabledRules } from "./findings.js";
import { type Config, type Finding, type ParsedDiff, PROTECTED_CATEGORIES } from "./types.js";

export const DIRECTIVE = "reviewee-ignore";
export const MIN_REASON = 10;
const MAX_BLOCK = 5;

const DIRECTIVE_RE = /reviewee-ignore\s+([A-Za-z0-9][A-Za-z0-9-]*)(?:\s+--\s*(.*))?/;
/** A line that holds only a comment (//, #, --, ;, /* *, <!-- ...). */
const COMMENT_ONLY_RE = /^\s*(?:\/\/|#|--|;|\/\*|\*|<!--)/;

export interface SuppressedFinding {
  finding: Finding;
  reason: string;
  directiveLine: number;
  addedInPr: boolean;
}

export interface RejectedException {
  finding: Finding;
  directiveLine: number;
  problem: "missing_reason" | "protected";
}

export interface ExceptionResult {
  kept: Finding[];
  suppressed: SuppressedFinding[];
  rejected: RejectedException[];
}

interface Directive {
  target: string;
  reason: string;
  /** 1-based line of the directive. */
  line: number;
}

function cleanComment(text: string): string {
  return text
    .replace(/^\s*(?:\/\/+|#+|--|;+|\/\*+|\*+|<!--)\s?/, "")
    .replace(/\s*(?:\*\/|-->)\s*$/, "")
    .trim();
}

function cleanReason(text: string): string {
  return text
    .replace(/\s*(?:\*\/|-->)\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Directives that apply to `line` (1-based) of a file. */
export function directivesFor(lines: string[], line: number): Directive[] {
  const out: Directive[] = [];
  const own = lines[line - 1];
  const sameLine = own === undefined ? null : DIRECTIVE_RE.exec(own);
  if (sameLine?.[1]) {
    out.push({ target: sameLine[1], reason: cleanReason(sameLine[2] ?? ""), line });
  }

  // Contiguous comment-only lines right above the finding.
  // `first` is the first line of that block; lines[n - 1] holds 1-based line n.
  let first = line;
  while (
    first - 1 >= 1 &&
    line - (first - 1) <= MAX_BLOCK &&
    COMMENT_ONLY_RE.test(lines[first - 2] ?? "")
  ) {
    first--;
  }
  for (let n = first; n < line; n++) {
    const m = DIRECTIVE_RE.exec(lines[n - 1] ?? "");
    if (!m?.[1]) continue;
    const parts = [m[2] ?? ""];
    // Reason continues on the following comment lines, up to the next directive.
    for (let k = n + 1; k < line && !DIRECTIVE_RE.test(lines[k - 1] ?? ""); k++) {
      parts.push(cleanComment(lines[k - 1] ?? ""));
    }
    out.push({ target: m[1], reason: cleanReason(parts.join(" ")), line: n });
  }
  return out;
}

export function applyExceptions(
  findings: Finding[],
  cfg: Config,
  diff: ParsedDiff,
  /** File contents (lines) of the PR head, by path. Missing files keep their findings. */
  sources: Map<string, string[]>,
): ExceptionResult {
  const rules = enabledRules(cfg);
  const files = new Map(diff.files.map((f) => [f.path, f]));
  const result: ExceptionResult = { kept: [], suppressed: [], rejected: [] };

  for (const finding of findings) {
    const lines = sources.get(finding.path);
    const target = finding.rule_id ?? finding.category;
    const directive = lines
      ? directivesFor(lines, finding.line).find((d) => d.target === target)
      : undefined;
    if (!directive) {
      result.kept.push(finding);
      continue;
    }

    const isProtected = finding.rule_id
      ? !!rules.get(finding.rule_id)?.protected
      : PROTECTED_CATEGORIES.has(finding.category);
    if (isProtected || directive.reason.length < MIN_REASON) {
      result.kept.push(finding);
      result.rejected.push({
        finding,
        directiveLine: directive.line,
        problem: isProtected ? "protected" : "missing_reason",
      });
      continue;
    }

    result.suppressed.push({
      finding,
      reason: directive.reason,
      directiveLine: directive.line,
      addedInPr: !!files.get(finding.path)?.addedLines.has(directive.line),
    });
  }
  return result;
}
