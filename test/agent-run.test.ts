import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it, vi } from "vitest";
import { estimateCostUsd } from "../src/agent/pricing.js";
import {
  addUsage,
  buildRequestParams,
  deriveStatus,
  emptyUsage,
  runReview,
} from "../src/agent/run.js";
import { ConfigSchema, type ReviewContext } from "../src/types.js";

describe("deriveStatus", () => {
  it("maps stop reasons", () => {
    expect(deriveStatus("end_turn")).toBe("complete");
    expect(deriveStatus("refusal")).toBe("refusal");
    expect(deriveStatus("max_tokens")).toBe("max_tokens");
    expect(deriveStatus("tool_use")).toBe("max_turns");
    expect(deriveStatus("model_context_window_exceeded")).toBe("context_window");
    // Nothing says the review finished, so it must not count as complete.
    for (const s of ["schema_enforcement_failed", "something_new", null, undefined]) {
      expect(deriveStatus(s)).toBe("interrupted");
    }
  });
});

describe("addUsage", () => {
  it("handles nulls and accumulates", () => {
    let t = addUsage(emptyUsage(), {
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: null,
      cache_creation_input_tokens: 3,
    });
    t = addUsage(t, { input_tokens: 1, output_tokens: null });
    t = addUsage(t, undefined);
    expect(t).toEqual({
      inputTokens: 11,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 3,
      requests: 3,
    });
  });
});

describe("buildRequestParams", () => {
  it("adds fallbacks only for supported models", () => {
    const supported = buildRequestParams(ConfigSchema.parse({ model: "claude-opus-5-5" }), "hi");
    expect(supported).toMatchObject({
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
    const other = buildRequestParams(ConfigSchema.parse({ model: "claude-haiku-5-5" }), "hi");
    expect(other).not.toHaveProperty("betas");
    expect(other).not.toHaveProperty("fallbacks");
  });

  it("never sends thinking, tool_choice, temperature", () => {
    for (const model of ["claude-opus-5-5", "claude-haiku-5-5"]) {
      const p = buildRequestParams(
        ConfigSchema.parse({ model, effort: "medium", max_turns: 12 }),
        "hi",
      );
      expect(p).not.toHaveProperty("thinking");
      expect(p).not.toHaveProperty("tool_choice");
      expect(p).not.toHaveProperty("temperature");
      expect(p).toMatchObject({
        max_tokens: 16000,
        output_config: { effort: "medium" },
        cache_control: { type: "ephemeral" },
        max_iterations: 12,
        thread: false,
        messages: [{ role: "user", content: "hi" }],
      });
    }
  });
});

describe("runReview", () => {
  it("makes no API call for an empty diff", async () => {
    const toolRunner = vi.fn();
    const client = { beta: { messages: { toolRunner } } } as unknown as Anthropic;
    const ctx: ReviewContext = {
      pr: {
        owner: "o",
        repo: "r",
        number: 1,
        title: "t",
        body: "",
        author: "a",
        baseSha: "a",
        headSha: "b",
        draft: false,
        fromFork: false,
        labels: [],
      },
      diff: { files: [] },
      incremental: false,
      lastReviewedSha: null,
      existingComments: [],
      skippedFiles: [],
    };
    const res = await runReview({
      ctx,
      cfg: ConfigSchema.parse({}),
      workspace: ".",
      apiKey: "k",
      repoInstructions: "",
      client,
    });
    expect(res.status).toBe("complete");
    expect(res.findings).toEqual([]);
    expect(toolRunner).not.toHaveBeenCalled();
  });
});

describe("estimateCostUsd", () => {
  const usage = {
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    cacheReadTokens: 1_000_000,
    cacheWriteTokens: 1_000_000,
    requests: 1,
  };

  it("computes known model prices", () => {
    const r = estimateCostUsd("claude-opus-5-5", usage);
    expect(r.exact).toBe(true);
    expect(r.usd).toBeCloseTo(4 + 20 + 0.2 + 5, 6);
    expect(estimateCostUsd("claude-sonnet-5-5", usage).usd).toBeCloseTo(2 + 10 + 0.1 + 2.5, 6);
  });

  it("prices the 5.6 models and Haiku's long prompts", () => {
    expect(estimateCostUsd("claude-sonnet-5-6", usage)).toEqual(
      estimateCostUsd("claude-sonnet-5-5", usage),
    );
    expect(estimateCostUsd("claude-opus-5-6", usage).exact).toBe(true);
    const short = { ...usage, inputTokens: 90_000, outputTokens: 0, cacheWriteTokens: 0 };
    const cost = (cacheReadTokens: number) =>
      estimateCostUsd("claude-haiku-5-5", { ...short, cacheReadTokens }).usd;
    expect(cost(10_000)).toBeCloseTo((90_000 * 0.1 + 10_000 * 0.01) / 1e6, 9);
    expect(cost(10_001)).toBeCloseTo((90_000 * 0.5 + 10_001 * 0.05) / 1e6, 9);
  });

  it("falls back to opus-5-5 prices as an estimate", () => {
    const r = estimateCostUsd("mystery", usage);
    expect(r.exact).toBe(false);
    expect(r.usd).toBeCloseTo(29.2, 6);
  });
});
