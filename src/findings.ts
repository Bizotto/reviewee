import { createHash } from "node:crypto";
import { atLeast, type Config, type Finding, type ReviewContext, severityRank } from "./types.js";

export function fingerprint(f: Pick<Finding, "path" | "category" | "title">): string {
  const title = f.title
    .toLowerCase()
    .replace(/[\p{N}\p{P}\p{S}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return createHash("sha256")
    .update(`${f.path}\n${f.category}\n${title}`)
    .digest("hex")
    .slice(0, 16);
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

  let list: Finding[] = [];
  for (const f of findings) {
    if (!atLeast(f.severity, cfg.min_severity))
      dropped.push({ finding: f, reason: "below min_severity" });
    else if (!files.has(f.path)) dropped.push({ finding: f, reason: "file not in diff" });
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
    (files.get(f.path)?.commentableLines.has(f.line) ? inline : summaryOnly).push(f);
  }
  return { inline, summaryOnly, dropped };
}
