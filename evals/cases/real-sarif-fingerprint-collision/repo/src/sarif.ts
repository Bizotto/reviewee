import type { SarifResult, ToolFinding } from "./types.js";

export function toFinding(r: SarifResult): ToolFinding {
  const fingerprint = Object.values(r.partialFingerprints ?? {})[0];
  return {
    id: fingerprint ?? `${r.ruleId}:${r.location.path}:${r.location.startLine}`,
    ruleId: r.ruleId,
    path: r.location.path,
    line: r.location.startLine,
    message: r.message.text,
  };
}

/** Findings of every report; the same finding in two reports is kept once. */
export function loadFindings(reports: SarifResult[][]): ToolFinding[] {
  const seen = new Set<string>();
  const out: ToolFinding[] = [];
  for (const f of reports.flat().map(toFinding)) {
    if (seen.has(f.id)) continue;
    seen.add(f.id);
    out.push(f);
  }
  return out;
}
