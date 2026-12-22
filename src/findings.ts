import { createHash } from "node:crypto";
import {
  atLeast,
  type Config,
  type ExistingBotComment,
  type Finding,
  LEVEL_SEVERITY,
  type ReviewContext,
  type Rule,
  severityRank,
} from "./types.js";

export const ALREADY_REPORTED = "already reported";
export const OVER_LIMIT = "over max_findings";

/** Enabled repository rules by id. */
export function enabledRules(cfg: Pick<Config, "rules">): Map<string, Rule> {
  return new Map(cfg.rules.filter((r) => r.enabled).map((r) => [r.id, r]));
}

/**
 * Whether a finding enters the gate (warning annotation, or a failed check with gate.mode: fail).
 * Rule findings: only when the repository marked the rule `blocking` AND the model traced the
 * violation (`confirmed`); a self-declared confidence is not proof, so `likely` never blocks.
 * Built-in findings: severity at or above gate.min_severity, as before.
 */
export function isGated(f: Finding, cfg: Config): boolean {
  if (f.rule_id) {
    const rule = enabledRules(cfg).get(f.rule_id);
    return !!rule?.blocking && f.confidence === "confirmed";
  }
  return atLeast(f.severity, cfg.gate.min_severity);
}

export function fingerprint(f: Pick<Finding, "path" | "category" | "title" | "rule_id">): string {
  const title = f.title
    .toLowerCase()
    .replace(/[\p{N}\p{P}\p{S}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return (
    createHash("sha256")
      // Built-in findings keep the category so markers posted by v1 still match.
      .update(`${f.path}\n${f.rule_id ?? f.category}\n${title}`)
      .digest("hex")
      .slice(0, 16)
  );
}

export interface DroppedFinding {
  finding: Finding;
  reason: string;
  /** The earlier comment that already reports it. */
  existing?: ExistingBotComment;
}

/**
 * The earlier comment that already reports `f`, if any. An outdated comment doesn't count unless
 * its thread was resolved: the code changed and the problem is still there, so it is worth a new
 * comment on the current line. Titles are written by the model and vary between runs, so the same
 * target on the same line also matches, unless the new finding is more severe.
 */
function alreadyReported(
  f: Finding,
  comments: ExistingBotComment[],
): ExistingBotComment | undefined {
  const fp = fingerprint(f);
  const target = f.rule_id ?? f.category;
  return comments.find((c) => {
    if (c.fingerprint === fp) return c.line !== null || !!c.resolved;
    return (
      c.path === f.path &&
      c.line === f.line &&
      c.meta?.target === target &&
      severityRank(f.severity) >= severityRank(c.meta.severity)
    );
  });
}

export function postProcess(
  findings: Finding[],
  ctx: Pick<ReviewContext, "diff" | "existingComments">,
  cfg: Config,
): {
  inline: Finding[];
  summaryOnly: Finding[];
  dropped: DroppedFinding[];
} {
  const dropped: DroppedFinding[] = [];
  const files = new Map(ctx.diff.files.map((f) => [f.path, f]));

  const rules = enabledRules(cfg);

  let list: Finding[] = [];
  for (const raw of findings) {
    let f = raw;
    if (f.rule_id) {
      const rule = rules.get(f.rule_id);
      if (!rule) {
        dropped.push({ finding: f, reason: `unknown or disabled rule ${f.rule_id}` });
        continue;
      }
      // Impact comes from the repository's config, never from the model.
      f = { ...f, severity: LEVEL_SEVERITY[rule.level] };
    } else if (!atLeast(f.severity, cfg.min_severity)) {
      // min_severity filters the built-in review only; rule levels are the repo's own choice.
      dropped.push({ finding: f, reason: "below min_severity" });
      continue;
    }
    if (!files.has(f.path)) dropped.push({ finding: f, reason: "file not in diff" });
    else list.push(f);
  }

  // Dedupe within the batch, keeping the more severe one.
  const best = new Map<string, Finding>();
  for (const f of list) {
    const fp = fingerprint(f);
    const prev = best.get(fp);
    if (!prev) best.set(fp, f);
    else if (severityRank(f.severity) < severityRank(prev.severity)) {
      dropped.push({ finding: prev, reason: "duplicate" });
      best.set(fp, f);
    } else dropped.push({ finding: f, reason: "duplicate" });
  }
  list = [...best.values()];

  list = list.filter((f) => {
    const existing = alreadyReported(f, ctx.existingComments);
    if (!existing) return true;
    dropped.push({ finding: f, reason: ALREADY_REPORTED, existing });
    return false;
  });

  // Findings that fail the check come first, and over the limit they still show in the summary:
  // a check can't fail, or pass, because of a finding nobody sees.
  const failsCheck = (f: Finding) => cfg.gate.mode === "fail" && isGated(f, cfg);
  const conf = (f: Finding) => (f.confidence === "confirmed" ? 0 : 1);
  list.sort(
    (a, b) =>
      Number(failsCheck(b)) - Number(failsCheck(a)) ||
      severityRank(a.severity) - severityRank(b.severity) ||
      conf(a) - conf(b) ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
      a.line - b.line,
  );

  const inline: Finding[] = [];
  const summaryOnly: Finding[] = [];
  const over = list.slice(cfg.max_findings);
  for (const f of over.filter((f) => !failsCheck(f)))
    dropped.push({ finding: f, reason: OVER_LIMIT });
  list = list.slice(0, cfg.max_findings);
  for (const f of list) {
    const infoOnly = !!f.rule_id && rules.get(f.rule_id)?.level === "info";
    const commentable = files.get(f.path)?.commentableLines.has(f.line);
    (commentable && !infoOnly ? inline : summaryOnly).push(f);
  }
  summaryOnly.push(...over.filter(failsCheck));
  return { inline, summaryOnly, dropped };
}
