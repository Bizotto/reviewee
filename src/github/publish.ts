import type { ExceptionResult } from "../exceptions.js";
import { TOO_LARGE } from "../filter.js";
import { fingerprint, isGated } from "../findings.js";
import { type OpenFinding, toStored } from "../gate.js";
import { messages } from "../i18n.js";
import { type TriageReport, type TriageRow, toolFingerprint } from "../triage.js";
import {
  type AgentResult,
  type Config,
  type Finding,
  fingerprintMarker,
  type Language,
  LEVEL_SEVERITY,
  MARKER_PREFIX,
  metaMarker,
  type ReviewContext,
  type ReviewState,
  type RuleLevel,
  SEVERITIES,
  SHA_RE,
  STATE_RE,
  shaMarker,
  stateMarker,
  type ToolLocation,
} from "../types.js";
import type { BotState, Octokit } from "./context.js";

/** GitHub rejects bodies over 65,536 characters. */
const MAX_BODY = 65_000;
/** Room for the state marker inside that body. */
const MAX_STATE = 20_000;
const MAX_SKIPPED_LISTED = 50;

/** Model-written text must not be able to forge our hidden markers. */
function stripMarkers(text: string): string {
  return text.replaceAll(new RegExp(`<!--\\s*${MARKER_PREFIX}`, "g"), "<!-- _");
}

function sanitize(text: string): string {
  return (
    stripMarkers(text)
      // Don't let model text ping people or teams (@user, @org/team).
      .replace(/(^|[^\w`])@(?=[A-Za-z0-9])/g, "$1@\u200b")
  );
}

/** Rule findings carry the severity derived from their level; map it back for display. */
const SEVERITY_LEVEL = Object.fromEntries(
  Object.entries(LEVEL_SEVERITY).map(([level, sev]) => [sev, level]),
) as Partial<Record<Finding["severity"], RuleLevel>>;

/** `[high] bug` for built-in findings, `[warning] ARCH-DUP-001` for rule findings. */
function label(f: Finding, lang: Language): string {
  const m = messages[lang];
  const level = f.rule_id ? SEVERITY_LEVEL[f.severity] : undefined;
  if (f.rule_id && level) return `[${m.level[level]}] ${f.rule_id}`;
  return `[${m.severity[f.severity]}] ${m.category[f.category]}`;
}

/** Shorter label for summary lists: `[high]` or `[warning] ARCH-DUP-001`. */
function shortLabel(f: Finding, lang: Language): string {
  return f.rule_id ? label(f, lang) : `[${messages[lang].severity[f.severity]}]`;
}

export function formatInlineComment(f: Finding, lang: Language, gated = false): string {
  const m = messages[lang];
  const likely = f.confidence === "likely" ? ` · ${m.likely}` : "";
  const parts = [
    `**${label(f, lang)}${likely}** ${sanitize(f.title)}`,
    `**${m.failureScenario}:** ${sanitize(f.failure_scenario)}`,
  ];
  if (f.suggestion?.trim()) {
    const longest = Math.max(0, ...(f.suggestion.match(/`+/g) ?? []).map((s) => s.length));
    const fence = "`".repeat(Math.max(3, longest + 1));
    // Code inside a fence never pings anyone; only strip forged markers so decorators stay intact.
    parts.push(`${fence}suggestion\n${stripMarkers(f.suggestion)}\n${fence}`);
  }
  parts.push(
    `${metaMarker({ target: f.rule_id ?? f.category, severity: f.severity, gated })}\n${fingerprintMarker(fingerprint(f))}`,
  );
  return parts.join("\n\n");
}

const locText = (l: ToolLocation) =>
  l.startLine
    ? `${l.path}:${l.startLine}${l.endLine && l.endLine !== l.startLine ? `-${l.endLine}` : ""}`
    : l.path;

/** Inline comment for a tool finding the agent confirmed. */
export function formatTriageComment(row: TriageRow, lang: Language): string {
  const m = messages[lang];
  const f = row.finding;
  const parts = [
    `**[${m.level[f.level]}] ${sanitize(f.ruleId)} · ${m.verdict.confirmed}** ${sanitize(f.message)}`,
    `**${m.why}:** ${sanitize(row.reason)}`,
  ];
  if (f.related.length) {
    parts.push(`**${m.alsoIn}:** ${f.related.map((l) => `\`${locText(l)}\``).join(", ")}`);
  }
  parts.push(`<sub>${sanitize(f.tool)}</sub>`);
  parts.push(fingerprintMarker(toolFingerprint(f)));
  return parts.join("\n\n");
}

function triageSection(triage: TriageReport, lang: Language): string | null {
  if (triage.rows.length === 0 && triage.reportErrors.length === 0) return null;
  const m = messages[lang];
  const inlineLine = new Map(triage.inline.map((x) => [x.row.finding.id, x.line]));
  const item = (r: TriageRow) => {
    const line = inlineLine.get(r.finding.id);
    const where = line ? ` _(${m.commentedInline} ${line})_` : "";
    const reason = r.reason ? `\n  ${m.why}: ${sanitize(r.reason)}` : "";
    return `- **${m.verdict[r.verdict]}** · ${sanitize(r.finding.ruleId)} \`${locText(r.finding.location)}\` — ${sanitize(r.finding.message)}${where}${reason}`;
  };
  const visible = triage.rows.filter((r) =>
    ["confirmed", "uncertain", "unclassified"].includes(r.verdict),
  );
  const dismissed = triage.rows.filter((r) => ["false_positive", "accepted"].includes(r.verdict));

  const counts = (["confirmed", "uncertain", "false_positive", "accepted", "unclassified"] as const)
    .map((v) => [v, triage.rows.filter((r) => r.verdict === v).length] as const)
    .filter(([, n]) => n > 0)
    .map(([v, n]) => `${n} ${m.verdict[v]}`);

  const out = [`### ${m.triageHeading(triage.rows.length)}`];
  if (counts.length) out.push(counts.join(" · "));
  if (visible.length) out.push(visible.map(item).join("\n"));
  if (dismissed.length) {
    const label = `${dismissed.length} ${m.verdict.false_positive} / ${m.verdict.accepted}`;
    out.push(
      `<details>\n<summary>${label}</summary>\n\n${dismissed.map(item).join("\n")}\n\n</details>`,
    );
  }
  if (triage.notTriaged > 0) out.push(`_${m.notTriaged(triage.notTriaged)}_`);
  if (triage.reportErrors.length) {
    const errs = triage.reportErrors.map((e) => `- \`${e.file}\`: ${sanitize(e.error)}`);
    out.push(
      `<details>\n<summary>${m.reportErrors(triage.reportErrors.length)}</summary>\n\n${errs.join("\n")}\n\n</details>`,
    );
  }
  return out.join("\n\n");
}

/** The state marker, dropping pending files from the end (least risky) if it would not fit. */
function fitState(state: ReviewState): string {
  let pending = state.pending;
  let marker = stateMarker(state);
  while (marker.length > MAX_STATE && pending.length > 0) {
    pending = pending.slice(0, Math.floor(pending.length * 0.8));
    marker = stateMarker({ ...state, pending });
  }
  return marker;
}

/**
 * Hidden markers that end the summary. Only a review that ran to completion records its SHA:
 * otherwise the next run would skip code nobody looked at.
 */
function reviewMarkers(sha: string, state: ReviewState): string {
  const hasState = state.pending.length + state.openGate.length > 0;
  return [...(hasState ? [fitState(state)] : []), shaMarker(sha)].join("\n");
}

const EMPTY_STATE: ReviewState = { pending: [], openGate: [] };

export function formatSummary(args: {
  result: AgentResult;
  ctx: ReviewContext;
  inline: Finding[];
  summaryOnly: Finding[];
  reviewedFiles: number;
  lang: Language;
  exceptions?: Pick<ExceptionResult, "suppressed" | "rejected">;
  triage?: TriageReport;
  /** Gated findings of earlier reviews that are still open. */
  openGate?: OpenFinding[];
  /** Findings dropped because an earlier comment already reports them. */
  repeated?: number;
  /** Findings dropped by max_findings. */
  overLimit?: number;
  state?: ReviewState;
}): string {
  const { result, ctx, inline, summaryOnly, reviewedFiles, lang, exceptions, triage } = args;
  const { openGate = [], repeated = 0, overLimit = 0, state = EMPTY_STATE } = args;
  const m = messages[lang];
  const all = [...inline, ...summaryOnly];
  const out: string[] = [`## ${m.title}`];

  if (result.status !== "complete") out.push(`> ⚠️ ${m.partialWarning[result.status]}`);
  if (result.summary.trim()) out.push(sanitize(result.summary.trim()));

  if (all.length === 0) {
    const known = openGate.length + repeated > 0;
    out.push(known ? m.noNewIssues(reviewedFiles) : m.noIssues(reviewedFiles));
  } else {
    const counts = SEVERITIES.map((s) => [s, all.filter((f) => f.severity === s).length] as const)
      .filter(([, n]) => n > 0)
      .map(([s, n]) => `${n} ${m.severity[s]}`);
    out.push(`**${m.foundCount(all.length)}** (${counts.join(", ")})`);
  }

  if (repeated > 0) out.push(m.repeated(repeated));
  if (overLimit > 0) out.push(m.overLimit(overLimit));
  const tooLarge = ctx.skippedFiles.filter((s) => s.reason === TOO_LARGE).length;
  if (tooLarge > 0) out.push(`> ⚠️ ${m.tooLarge(tooLarge)}`);

  if (openGate.length > 0) {
    const items = openGate.map(({ finding: f, url }) => {
      const where = `\`${f.path}:${f.line}\``;
      return `- ${url ? `[${where}](${url})` : where} — ${label(f, lang)} ${sanitize(f.title)}`;
    });
    out.push(`### ${m.openHeading(openGate.length)}\n\n${items.join("\n")}\n\n${m.openHint}`);
  }

  if (summaryOnly.length > 0) {
    const items = summaryOnly.map(
      (f) =>
        `- \`${f.path}:${f.line}\` — ${shortLabel(f, lang)} ${sanitize(f.title)}\n  ${m.failureScenario}: ${sanitize(f.failure_scenario)}`,
    );
    out.push(`### ${m.outsideDiffHeading}\n\n${items.join("\n")}`);
  }

  const triageMd = triage ? triageSection(triage, lang) : null;
  if (triageMd) out.push(triageMd);

  if (exceptions?.rejected.length) {
    const items = exceptions.rejected.map(
      (r) =>
        `- \`${r.finding.path}:${r.directiveLine}\` — ${r.finding.rule_id ?? r.finding.category}: ${m.rejectedException[r.problem]}`,
    );
    out.push(`### ${m.rejectedExceptionsHeading}\n\n${items.join("\n")}`);
  }

  // Suppressions stay visible so a human reviewer can challenge them.
  if (exceptions?.suppressed.length) {
    const items = exceptions.suppressed.map(
      (x) =>
        `- \`${x.finding.path}:${x.finding.line}\` — ${shortLabel(x.finding, lang)} ${sanitize(x.finding.title)}\n  ↳ ${sanitize(x.reason)}${x.addedInPr ? ` _(${m.exceptionAddedInPr})_` : ""}`,
    );
    out.push(
      `<details>\n<summary>${m.exceptionsHeading(exceptions.suppressed.length)}</summary>\n\n${items.join("\n")}\n\n</details>`,
    );
  }

  if (ctx.incremental && ctx.lastReviewedSha) {
    out.push(`_${m.incrementalNote(ctx.lastReviewedSha.slice(0, 7))}_`);
  }

  if (ctx.skippedFiles.length > 0) {
    const items = ctx.skippedFiles
      .slice(0, MAX_SKIPPED_LISTED)
      .map((s) => `- \`${s.path}\` — ${s.reason}`);
    if (ctx.skippedFiles.length > items.length) items.push("- …");
    out.push(
      `<details>\n<summary>${m.skippedHeading(ctx.skippedFiles.length)}</summary>\n\n${items.join("\n")}\n\n</details>`,
    );
  }

  out.push(
    `<sub>${m.footer(result.model, result.usage.requests, result.costKnown === false ? null : result.estimatedCostUsd, result.durationMs / 1000)}</sub>`,
  );
  const markers = result.status === "complete" ? reviewMarkers(ctx.pr.headSha, state) : "";
  let text = out.join("\n\n");
  const room = MAX_BODY - markers.length;
  if (text.length > room) text = `${text.slice(0, room - 200)}…\n\n_${m.truncated}_`;
  return markers ? `${text}\n\n${markers}` : text;
}

/** Moves the markers of the last review forward, for runs that must not post anything new. */
async function advanceLastReview(
  octokit: Octokit,
  ctx: ReviewContext,
  last: NonNullable<BotState["lastReview"]>,
  state: ReviewState,
): Promise<void> {
  const text = last.body.replace(STATE_RE, "").replace(SHA_RE, "").trimEnd();
  await octokit.rest.pulls.updateReview({
    owner: ctx.pr.owner,
    repo: ctx.pr.repo,
    pull_number: ctx.pr.number,
    review_id: last.id,
    body: `${text}\n\n${reviewMarkers(ctx.pr.headSha, state)}`,
  });
}

export async function publishReview(
  octokit: Octokit,
  args: {
    ctx: ReviewContext;
    inline: Finding[];
    summaryOnly: Finding[];
    result: AgentResult;
    cfg: Config;
    reviewedFiles: number;
    exceptions?: Pick<ExceptionResult, "suppressed" | "rejected">;
    triage?: TriageReport;
    openGate?: OpenFinding[];
    repeated?: number;
    overLimit?: number;
    state?: ReviewState;
    lastReview?: BotState["lastReview"];
    log?: (msg: string) => void;
  },
): Promise<{ url: string | null; postedInline: number }> {
  const { ctx, inline, summaryOnly, result, cfg, reviewedFiles, exceptions, triage } = args;
  const { openGate, repeated, overLimit, state = EMPTY_STATE, lastReview } = args;
  const lang = cfg.language;
  const triageWorthShowing = (triage?.rows ?? []).some((r) => r.verdict !== "false_positive");
  if (
    inline.length + summaryOnly.length === 0 &&
    !triageWorthShowing &&
    result.status === "complete" &&
    state.pending.length === 0 &&
    cfg.quiet_when_clean
  ) {
    if (lastReview) {
      try {
        await advanceLastReview(octokit, ctx, lastReview, state);
      } catch (err) {
        // Only costs a wider review next time.
        args.log?.(`Could not update the last review: ${(err as Error).message}`);
      }
    }
    return { url: null, postedInline: 0 };
  }

  const base = {
    owner: ctx.pr.owner,
    repo: ctx.pr.repo,
    pull_number: ctx.pr.number,
    commit_id: ctx.pr.headSha,
    event: "COMMENT" as const,
  };
  const body = formatSummary({
    result,
    ctx,
    inline,
    summaryOnly,
    reviewedFiles,
    lang,
    exceptions,
    triage,
    openGate,
    repeated,
    overLimit,
    state,
  });
  const comments = [
    ...inline.map((f) => ({
      path: f.path,
      line: f.line,
      side: "RIGHT" as const,
      body: formatInlineComment(f, lang, isGated(f, cfg)),
    })),
    ...(triage?.inline ?? []).map(({ row, line }) => ({
      path: row.finding.location.path,
      line,
      side: "RIGHT" as const,
      body: formatTriageComment(row, lang),
    })),
  ];

  try {
    const { data } = await octokit.rest.pulls.createReview({ ...base, body, comments });
    return { url: data.html_url, postedInline: comments.length };
  } catch (err) {
    // 422: GitHub rejected at least one line. Retry once with everything in the body.
    if ((err as { status?: number }).status !== 422 || comments.length === 0) throw err;
    const fallbackBody = formatSummary({
      result,
      ctx,
      inline: [],
      summaryOnly: [...inline, ...summaryOnly],
      reviewedFiles,
      lang,
      exceptions,
      // Confirmed tool findings are already listed in the triage section.
      triage: triage ? { ...triage, inline: [] } : undefined,
      openGate,
      repeated,
      overLimit,
      // Without inline comments, the gated ones must be tracked in the summary.
      state: {
        ...state,
        openGate: [...state.openGate, ...inline.filter((f) => isGated(f, cfg)).map(toStored)],
      },
    });
    const { data } = await octokit.rest.pulls.createReview({ ...base, body: fallbackBody });
    return { url: data.html_url, postedInline: 0 };
  }
}
