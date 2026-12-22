import { shaMarker } from "./state.js";
import type { AgentResult } from "./types.js";

export function formatSummary(result: AgentResult, headSha: string): string {
  const out = ["## Review"];
  if (result.status !== "complete") {
    out.push(`> The review stopped early (${result.status}) and may be incomplete.`);
  }
  out.push(result.summary);
  out.push(`${result.findings.length} finding(s)`);
  if (result.status === "complete") out.push(shaMarker(headSha));
  return out.join("\n\n");
}
