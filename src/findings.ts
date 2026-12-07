import { createHash } from "node:crypto";
import {
  atLeast,
  type Config,
  type Finding,
  LEVEL_SEVERITY,
  type ReviewContext,
  type Rule,
  severityRank,
} from "./types.js";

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

export function postProcess(
  findings: Finding[],
  ctx: Pick<ReviewContext, "diff" | "existingComments">,
  cfg: Config,
): {
  inline: Finding[];
  summaryOnly: Finding[];
  dropped: { finding: Finding; reason: string }[];
} {
  const dropped: { finding: Finding; reason: string }[] = [];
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

  const existing = new Set(ctx.existingComments.map((c) => c.fingerprint));
  list = list.filter((f) => {
    if (!existing.has(fingerprint(f))) return true;
    dropped.push({ finding: f, reason: "already reported" });
    return false;
  });

  const conf = (f: Finding) => (f.confidence === "confirmed" ? 0 : 1);
  list.sort(
    (a, b) =>
      severityRank(a.severity) - severityRank(b.severity) ||
      conf(a) - conf(b) ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
      a.line - b.line,
  );

  for (const f of list.slice(cfg.max_findings))
    dropped.push({ finding: f, reason: "over max_findings" });
  list = list.slice(0, cfg.max_findings);

  const inline: Finding[] = [];
  const summaryOnly: Finding[] = [];
  for (const f of list) {
    const infoOnly = !!f.rule_id && rules.get(f.rule_id)?.level === "info";
    const commentable = files.get(f.path)?.commentableLines.has(f.line);
    (commentable && !infoOnly ? inline : summaryOnly).push(f);
  }
  return { inline, summaryOnly, dropped };
}
