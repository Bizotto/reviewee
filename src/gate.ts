/**
 * Gated findings that earlier reviews left open.
 *
 * A review only looks at the new commits and never repeats a comment, so its own findings are
 * not enough to decide the check: re-running the job, or pushing an unrelated commit, would
 * turn it green with the problem still there. A gated finding stays open until one of:
 * - the commented line changes (GitHub marks the comment outdated; the new line is reviewed);
 * - someone resolves the review thread;
 * - a justified reviewee-ignore comment covers it;
 * - the repository's config no longer gates it.
 * Findings without an inline comment have no thread to follow; they stay open until their
 * file changes.
 */
import { applyExceptions } from "./exceptions.js";
import { isGated } from "./findings.js";
import type { BotState } from "./github/context.js";
import {
  CATEGORIES,
  type Config,
  type Finding,
  RULE_ID_RE,
  type Severity,
  type StoredFinding,
} from "./types.js";

export interface OpenFinding {
  finding: Finding;
  /** The inline comment that reported it; absent for findings kept in the summary state. */
  commentId?: number;
  url?: string;
}

/** Rebuilds enough of a finding to run it through the gate and the exceptions again. */
function revive(f: {
  path: string;
  line: number;
  target: string;
  severity: Severity;
  title?: string;
}): Finding {
  const isRule = RULE_ID_RE.test(f.target);
  return {
    path: f.path,
    line: f.line,
    severity: f.severity,
    category: CATEGORIES.find((c) => c === f.target) ?? "bug",
    title: f.title ?? f.target,
    failure_scenario: "",
    // Only confirmed rule violations are gated in the first place.
    confidence: "confirmed",
    ...(isRule ? { rule_id: f.target } : {}),
  };
}

export const toStored = (f: Finding): StoredFinding => ({
  path: f.path,
  line: f.line,
  target: f.rule_id ?? f.category,
  severity: f.severity,
  title: f.title,
});

export async function findOpenGate(args: {
  bot: Pick<BotState, "existingComments" | "state">;
  cfg: Config;
  /** Files changed since the last review; "all" when the whole PR is reviewed again. */
  touched: ReadonlySet<string> | "all";
  readSources: (paths: string[]) => Promise<Map<string, string[]>>;
}): Promise<OpenFinding[]> {
  const { bot, cfg, touched } = args;

  const commented: OpenFinding[] = [];
  for (const c of bot.existingComments) {
    if (!c.meta?.gated || c.resolved || c.line === null) continue;
    const finding = revive({ ...c.meta, path: c.path, line: c.line, title: c.title });
    if (isGated(finding, cfg)) commented.push({ finding, commentId: c.id, url: c.url });
  }
  const sources = await args.readSources(commented.map((o) => o.finding.path));
  const { kept } = applyExceptions(
    commented.map((o) => o.finding),
    cfg,
    { files: [] },
    sources,
  );
  const stillOpen = new Set(kept);

  const stored = (bot.state?.openGate ?? [])
    .filter((s) => touched !== "all" && !touched.has(s.path))
    .map((s) => ({ finding: revive(s) }))
    .filter((o) => isGated(o.finding, cfg));

  return [...commented.filter((o) => stillOpen.has(o.finding)), ...stored];
}
