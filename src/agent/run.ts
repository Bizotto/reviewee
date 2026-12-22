import Anthropic from "@anthropic-ai/sdk";
import { enabledRules } from "../findings.js";
import type { AgentResult, Config, ReviewContext, UsageTotals } from "../types.js";
import { estimateCostUsd } from "./pricing.js";
import { buildUserMessage, SYSTEM_PROMPT } from "./prompt.js";
import { createTools, FindingCollector, TriageCollector } from "./tools.js";

const FALLBACK_MODELS = new Set([
  "claude-opus-5-6",
  "claude-sonnet-5-6",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-opus-5",
  "claude-fable-5-2",
  "claude-fable-5-1",
]);

export function deriveStatus(stopReason: string | null | undefined): AgentResult["status"] {
  switch (stopReason) {
    case "end_turn":
    case "stop_sequence":
      return "complete";
    case "refusal":
      return "refusal";
    case "max_tokens":
      return "max_tokens";
    case "tool_use":
    case "pause_turn":
      return "max_turns";
    case "model_context_window_exceeded":
      return "context_window";
    default:
      // schema_enforcement_failed, no stop reason, or one this version doesn't know: nothing
      // says the review finished, so don't claim it did.
      return "interrupted";
  }
}

export function emptyUsage(): UsageTotals {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 0 };
}

export function addUsage(totals: UsageTotals, usage: unknown): UsageTotals {
  const u = (usage ?? {}) as Record<string, number | null | undefined>;
  return {
    inputTokens: totals.inputTokens + (u.input_tokens ?? 0),
    outputTokens: totals.outputTokens + (u.output_tokens ?? 0),
    cacheReadTokens: totals.cacheReadTokens + (u.cache_read_input_tokens ?? 0),
    cacheWriteTokens: totals.cacheWriteTokens + (u.cache_creation_input_tokens ?? 0),
    requests: totals.requests + 1,
  };
}

/** Request params without `tools`, so tests can assert what is (not) sent. */
export function buildRequestParams(cfg: Config, userMessage: string) {
  const base = {
    model: cfg.model,
    max_tokens: 16000, // per request; fits the non-streaming limit with room for thinking
    output_config: { effort: cfg.effort },
    cache_control: { type: "ephemeral" as const },
    system: SYSTEM_PROMPT,
    messages: [{ role: "user" as const, content: userMessage }],
    max_iterations: cfg.max_turns,
    // The runner would otherwise use a message thread, where the API may skip `fallbacks`.
    thread: false as const,
  };
  if (FALLBACK_MODELS.has(cfg.model)) {
    return {
      ...base,
      betas: ["server-side-fallback-2026-07-01"] as string[],
      fallbacks: "default" as const,
    };
  }
  return base;
}

export interface RunReviewInput {
  ctx: ReviewContext;
  cfg: Config;
  workspace: string;
  apiKey: string;
  repoInstructions: string;
  log?: (msg: string) => void;
  client?: Anthropic;
  signal?: AbortSignal;
}

export async function runReview(input: RunReviewInput): Promise<AgentResult> {
  const { ctx, cfg, workspace, apiKey, repoInstructions, signal } = input;
  const log = input.log ?? (() => {});
  const started = Date.now();
  let usage = emptyUsage();
  let costUsd = 0;
  let costKnown = true;

  const triage = new TriageCollector();
  const finish = (
    status: AgentResult["status"],
    summary: string,
    findings: AgentResult["findings"],
  ): AgentResult => ({
    findings,
    summary,
    status,
    usage,
    estimatedCostUsd: costUsd,
    costKnown,
    durationMs: Date.now() - started,
    model: cfg.model,
    triage: triage.verdicts,
  });

  if (ctx.diff.files.length === 0) return finish("complete", "", []);

  const collector = new FindingCollector(cfg.max_findings * 3);
  const rules = [...enabledRules(cfg).values()];
  const tools = createTools({
    workspace,
    diff: ctx.diff,
    collector,
    ruleIds: rules.map((r) => r.id),
    toolFindings: ctx.toolFindings,
    triage,
  });
  const userMessage = buildUserMessage({
    pr: ctx.pr,
    diff: ctx.diff,
    incremental: ctx.incremental,
    lastReviewedSha: ctx.lastReviewedSha,
    language: cfg.language,
    repoInstructions,
    skippedFiles: ctx.skippedFiles,
    rules,
    toolFindings: ctx.toolFindings,
  });

  try {
    const client =
      input.client ?? new Anthropic({ apiKey, maxRetries: 3, timeout: 10 * 60 * 1000 });
    const runner = client.beta.messages.toolRunner(
      { ...buildRequestParams(cfg, userMessage), tools },
      signal ? { signal } : undefined,
    );
    let last: Awaited<ReturnType<typeof runner.runUntilDone>> | undefined;
    for await (const message of runner) {
      last = message as typeof last;
      if (!last) continue;
      usage = addUsage(usage, last.usage);
      // Per request: the price can depend on the prompt size, and a fallback model on who served.
      const cost = estimateCostUsd(last.model ?? cfg.model, addUsage(emptyUsage(), last.usage));
      costUsd += cost.usd;
      costKnown &&= cost.exact;
      const u = last.usage;
      log(
        `request #${usage.requests}: stop_reason=${last.stop_reason} in=${u?.input_tokens ?? 0} out=${u?.output_tokens ?? 0} cache_read=${u?.cache_read_input_tokens ?? 0} findings=${collector.findings.length}`,
      );
    }
    const summary = last
      ? last.content
          .filter((b) => b.type === "text")
          .map((b) => (b as { text: string }).text)
          .join("")
          .trim()
      : "";
    return finish(deriveStatus(last?.stop_reason), summary, collector.findings);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`agent error: ${message}`);
    return finish(
      "error",
      apiKey ? message.split(apiKey).join("[redacted]") : message,
      collector.findings,
    );
  }
}
