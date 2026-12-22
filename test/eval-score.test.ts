import { describe, expect, it } from "vitest";
import { type Expected, passRates, scoreRun, summarize } from "../evals/score.js";
import { finding } from "./helpers.js";

const bug: Expected = { path: "src/a.ts", line: 5, tolerance: 1, note: "n" };
const result = { status: "complete" as const, estimatedCostUsd: 0.5, costKnown: true };
const run = (over: Partial<Parameters<typeof scoreRun>[0]> = {}) =>
  scoreRun({ name: "c", expected: [bug], findings: [finding()], result, seconds: 10, ...over });

describe("scoreRun", () => {
  it("matches each expected bug once, by path, tolerance and rule", () => {
    expect(run()).toMatchObject({ matched: 1, found: 1, missed: [], falsePositives: [] });
    expect(run({ findings: [finding({ line: 7 })] })).toMatchObject({ matched: 0 });
    expect(run({ findings: [finding(), finding({ line: 6 })] }).falsePositives).toHaveLength(1);
    expect(run({ expected: [{ ...bug, rule_id: "R-1" }] })).toMatchObject({ matched: 0 });
  });

  it("neither requires nor punishes an optional item", () => {
    const expected = [{ ...bug, line: 9, optional: true }, bug];
    const both = run({ expected, findings: [finding(), finding({ line: 9 })] });
    expect(both).toMatchObject({ expected: 1, found: 1, matched: 1, missed: [] });
    expect(both.falsePositives).toEqual([]);
    expect(run({ expected })).toMatchObject({ expected: 1, matched: 1, missed: [] });
    // Only the optional one: the bug itself was still missed.
    expect(run({ expected, findings: [finding({ line: 9 })] }).missed).toEqual([bug]);
  });

  it("counts a missing or wrong verdict", () => {
    const expectedTriage = [{ id: "x", verdict: ["confirmed" as const], note: "n" }];
    expect(run({ expectedTriage }).triageWrong[0]?.got).toBe("none");
    const triage = [{ id: "x", verdict: "confirmed" as const, reason: "r" }];
    expect(run({ expectedTriage, triage }).triageWrong).toEqual([]);
  });
});

describe("summaries", () => {
  it("aggregates repeats and reports how often each case was fully right", () => {
    const runs = [
      run(),
      run({ findings: [] }),
      run({ result: { ...result, status: "max_turns", costKnown: false } }),
    ];
    expect(summarize(runs)).toMatchObject({
      runs: 3,
      incomplete: 1,
      recall: 2 / 3,
      precision: 1,
      totalCostUsd: 1.5,
      costKnown: false,
    });
    expect(passRates(runs).get("c")).toBe("1/3");
  });
});
