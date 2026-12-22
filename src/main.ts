/**
 * GitHub Action entrypoint: reads inputs and the event, runs the pipeline,
 * applies the gate (warn/fail) and writes the job summary.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as core from "@actions/core";
import * as github from "@actions/github";
import type { OpenFinding } from "./gate.js";
import { type PipelineOutcome, reviewPullRequest } from "./pipeline.js";
import type { Config, Finding } from "./types.js";

const execFileAsync = promisify(execFile);
/** Hard stop for the agent, below a typical 15 min job timeout. */
const AGENT_TIMEOUT_MS = 12 * 60 * 1000;

function optionalInt(name: string): number | undefined {
  const raw = core.getInput(name).trim();
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n)) throw new Error(`Input "${name}" must be an integer, got "${raw}"`);
  return n;
}

async function checkedOutSha(workspace: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: workspace });
    return stdout.trim();
  } catch {
    return null;
  }
}

async function run(): Promise<void> {
  const prPayload = github.context.payload.pull_request;
  if (!prPayload) {
    core.notice("review-agent only runs on pull_request events; skipping.");
    return;
  }
  const { repo } = github.context;

  const apiKey = core.getInput("anthropic_api_key");
  if (!apiKey) {
    // Secrets are not exposed to workflows triggered from forks.
    core.notice("anthropic_api_key is empty (PR from a fork?); skipping review.");
    return;
  }
  core.setSecret(apiKey);

  const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
  const headSha: string | undefined = prPayload.head?.sha;
  const localSha = await checkedOutSha(workspace);
  if (headSha && localSha && localSha !== headSha) {
    core.warning(
      `Checked-out commit ${localSha.slice(0, 7)} is not the PR head ${headSha.slice(0, 7)}. ` +
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression for the user
        "Use actions/checkout with `ref: ${{ github.event.pull_request.head.sha }}` " +
        "so the agent reads the same code the diff refers to.",
    );
  }

  const octokit = github.getOctokit(core.getInput("github_token", { required: true }));
  const outcome = await reviewPullRequest({
    octokit,
    owner: repo.owner,
    repo: repo.repo,
    number: prPayload.number,
    workspace,
    apiKey,
    configPath: core.getInput("config_path") || ".review-agent.yml",
    toolReports: core.getInput("tool_reports").trim() || undefined,
    overrides: {
      model: core.getInput("model") || undefined,
      effort: core.getInput("effort") || undefined,
      max_findings: optionalInt("max_findings"),
    },
    log: (msg) => core.info(msg),
    signal: AbortSignal.timeout(AGENT_TIMEOUT_MS),
  });

  await report(outcome);
}

/** Annotates gated findings and fails the check when the repository asks for it. */
function applyGate(cfg: Config, found: Finding[], open: OpenFinding[]): void {
  if (cfg.gate.mode === "off" || found.length + open.length === 0) return;
  for (const f of [...found, ...open.map((o) => o.finding)]) {
    core.warning(`[${f.rule_id ?? f.severity}] ${f.title}`, {
      title: "review-agent",
      file: f.path,
      startLine: f.line,
    });
  }
  const msg =
    `${found.length + open.length} gated finding(s): severity at or above ` +
    `"${cfg.gate.min_severity}", or confirmed violations of blocking rules.` +
    (open.length
      ? ` ${open.length} from earlier reviews: fix the commented line, resolve the ` +
        "conversation, or justify it with reviewee-ignore, then run again."
      : "");
  if (cfg.gate.mode === "fail") core.setFailed(msg);
  else core.warning(msg);
}

async function report(outcome: PipelineOutcome): Promise<void> {
  if (outcome.kind === "skipped") {
    core.notice(`review-agent skipped: ${outcome.reason}`);
    core.setOutput("findings_count", 0);
    if (outcome.cfg) applyGate(outcome.cfg, [], outcome.openGate ?? []);
    return;
  }

  const { cfg, result, inline, summaryOnly, gated, openGate, reviewUrl, triage } = outcome;
  core.setOutput("findings_count", inline.length + summaryOnly.length);
  core.setOutput("review_url", reviewUrl ?? "");

  if (result.status !== "complete") {
    core.warning(`Review is partial: agent stopped with status "${result.status}".`);
  }

  applyGate(cfg, gated, openGate);

  await core.summary
    .addHeading("Claude Review", 2)
    .addTable([
      [
        { data: "Status", header: true },
        { data: "Findings", header: true },
        { data: "Requests", header: true },
        { data: "Tokens in / out / cache read", header: true },
        { data: "Est. cost", header: true },
        { data: "Duration", header: true },
      ],
      [
        result.status,
        String(inline.length + summaryOnly.length),
        String(result.usage.requests),
        `${result.usage.inputTokens} / ${result.usage.outputTokens} / ${result.usage.cacheReadTokens}`,
        result.costKnown === false ? "unknown" : `$${result.estimatedCostUsd.toFixed(3)}`,
        `${Math.round(result.durationMs / 1000)}s`,
      ],
    ])
    .addRaw(
      triage.rows.length
        ? `\nTool findings triaged: ${triage.rows.length} (${triage.rows.filter((r) => r.verdict === "confirmed").length} confirmed)\n`
        : "",
    )
    .addRaw(reviewUrl ? `\n[Open review](${reviewUrl})\n` : "\nNo review posted.\n")
    .write();
}

run().catch((err: unknown) => {
  core.setFailed(err instanceof Error ? err.message : String(err));
});
