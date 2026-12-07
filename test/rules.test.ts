import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildUserMessage, SYSTEM_PROMPT } from "../src/agent/prompt.js";
import { createTools, FindingCollector } from "../src/agent/tools.js";
import { parseConfig } from "../src/config.js";
import { applyExceptions, directivesFor } from "../src/exceptions.js";
import { fingerprint, isGated, postProcess } from "../src/findings.js";
import { formatInlineComment, formatSummary } from "../src/github/publish.js";
import type { Config, Finding } from "../src/types.js";
import { ctxOf, diffOf, file, finding, pr, resultOf } from "./helpers.js";

const RULES_YAML = `
rules:
  - id: ARCH-DUP-001
    level: warning
    description: Duplicated logic that carries the same business responsibility.
    exclusions: [Independent business flows, Structural similarity only]
    examples:
      valid: [handleNext of create vs migrate journeys]
      invalid: [Same discount calculation in two modules]
  - id: SEC-LOG-001
    level: error
    blocking: true
    protected: true
    description: Tokens or passwords written to logs.
  - id: MAINT-INFO-001
    level: info
    description: Generic utility living inside a feature folder.
  - id: OFF-001
    enabled: false
    description: Disabled rule.
`;

const cfg = (extra = ""): Config => parseConfig(`${RULES_YAML}${extra}`, {});
const ruleFinding = (over: Partial<Finding> = {}): Finding =>
  finding({ rule_id: "ARCH-DUP-001", category: "maintainability", line: 10, ...over });

describe("rules config", () => {
  it("keeps v1 behavior when no rules are configured", () => {
    expect(parseConfig(null, {}).rules).toEqual([]);
    expect(parseConfig("max_findings: 5", {}).rules).toEqual([]);
  });

  it("applies defaults", () => {
    const off = cfg().rules.find((r) => r.id === "OFF-001");
    expect(off).toMatchObject({
      enabled: false,
      level: "warning",
      blocking: false,
      protected: false,
      exclusions: [],
      examples: { valid: [], invalid: [] },
    });
  });

  it("rejects duplicate ids, lowercase ids and unknown keys", () => {
    expect(() => parseConfig(`${RULES_YAML}  - id: OFF-001\n    description: again\n`, {})).toThrow(
      /duplicate rule id "OFF-001"/,
    );
    expect(() => parseConfig("rules:\n  - id: bug\n    description: x\n", {})).toThrow(
      /rules\.0\.id/,
    );
    expect(() =>
      parseConfig("rules:\n  - id: A-1\n    description: x\n    severity: high\n", {}),
    ).toThrow(/Invalid \.review-agent\.yml/);
  });
});

describe("severity and blocking come from the config", () => {
  const ctx = ctxOf({ diff: diffOf(file("src/a.ts", [10, 11, 12])) });

  it("overrides the model's severity with the rule level", () => {
    const { inline } = postProcess([ruleFinding({ severity: "critical" })], ctx, cfg());
    expect(inline[0]?.severity).toBe("medium");
  });

  it("drops unknown and disabled rules", () => {
    const { inline, dropped } = postProcess(
      [ruleFinding({ rule_id: "NOPE-1" }), ruleFinding({ rule_id: "OFF-001", line: 11 })],
      ctx,
      cfg(),
    );
    expect(inline).toEqual([]);
    expect(dropped.map((d) => d.reason)).toEqual([
      "unknown or disabled rule NOPE-1",
      "unknown or disabled rule OFF-001",
    ]);
  });

  it("sends info rules to the summary only and ignores min_severity for rules", () => {
    const { inline, summaryOnly } = postProcess(
      [ruleFinding({ rule_id: "MAINT-INFO-001", severity: "critical" })],
      ctx,
      cfg(),
    );
    expect(inline).toEqual([]);
    expect(summaryOnly[0]?.severity).toBe("low");
  });

  it("blocks only confirmed violations of blocking rules", () => {
    const c = cfg();
    const sec = { rule_id: "SEC-LOG-001", category: "security" as const };
    expect(isGated(finding({ ...sec, confidence: "confirmed" }), c)).toBe(true);
    expect(isGated(finding({ ...sec, confidence: "likely" }), c)).toBe(false);
    expect(isGated(ruleFinding({ confidence: "confirmed", severity: "critical" }), c)).toBe(false);
    expect(isGated(finding({ severity: "high" }), c)).toBe(true); // built-in, as in v1
    expect(isGated(finding({ severity: "medium" }), c)).toBe(false);
  });

  it("keeps v1 fingerprints for built-in findings and separates rules", () => {
    const f = finding({ title: "Missing await" });
    const v1 = createHash("sha256")
      .update(`${f.path}\n${f.category}\nmissing await`)
      .digest("hex")
      .slice(0, 16);
    expect(fingerprint(f)).toBe(v1);
    expect(fingerprint({ ...f, rule_id: "ARCH-DUP-001" })).not.toBe(v1);
  });
});

describe("justified exceptions", () => {
  const diff = diffOf(file("src/a.ts", [3, 5, 8, 12], { addedLines: new Set([3, 5, 8, 12]) }));
  const src = [
    "import x from 'x';", // 1
    "// reviewee-ignore ARCH-DUP-001 -- independent journeys,", // 2
    "// migration evolves separately from creation", // 3
    "const a = 1;", // 4
    "const b = 2; // reviewee-ignore ARCH-DUP-001 --", // 5
    "/* reviewee-ignore SEC-LOG-001 -- we need this in staging */", // 6
    "", // 7
    "log(token); // reviewee-ignore bug -- intentional and reviewed by security team", // 8
    "// reviewee-ignore security -- trust me, this is fine here", // 9
    "eval(x);", // 10
    "foo(); // reviewee-ignore ARCH-DUP-001 -- belongs to the line above only", // 11
    "bar();", // 12
  ];
  const sources = new Map([["src/a.ts", src]]);

  it("parses a directive in the comment block above, with a multi-line reason", () => {
    expect(directivesFor(src, 4)).toEqual([
      {
        target: "ARCH-DUP-001",
        reason: "independent journeys, migration evolves separately from creation",
        line: 2,
      },
    ]);
  });

  it("does not apply a trailing directive of a code line to the next line", () => {
    expect(directivesFor(src, 12)).toEqual([]);
  });

  it("suppresses with a reason and flags exceptions added in the PR", () => {
    const res = applyExceptions([ruleFinding({ line: 4 })], cfg(), diff, sources);
    expect(res.kept).toEqual([]);
    expect(res.suppressed[0]).toMatchObject({ directiveLine: 2, addedInPr: false });
    const added = applyExceptions([finding({ line: 8, category: "bug" })], cfg(), diff, sources);
    expect(added.suppressed[0]).toMatchObject({ directiveLine: 8, addedInPr: true });
  });

  it("keeps the finding when the reason is missing", () => {
    const res = applyExceptions([ruleFinding({ line: 5 })], cfg(), diff, sources);
    expect(res.kept).toHaveLength(1);
    expect(res.rejected[0]).toMatchObject({ problem: "missing_reason", directiveLine: 5 });
  });

  it("never suppresses protected rules or the security category", () => {
    const res = applyExceptions(
      [
        finding({ line: 7, rule_id: "SEC-LOG-001", category: "security" }),
        finding({ line: 10, category: "security" }),
      ],
      cfg(),
      diff,
      sources,
    );
    expect(res.kept).toHaveLength(2);
    expect(res.rejected.map((r) => r.problem)).toEqual(["protected", "protected"]);
  });

  it("ignores directives for another target", () => {
    const res = applyExceptions([finding({ line: 4, category: "bug" })], cfg(), diff, sources);
    expect(res.kept).toHaveLength(1);
    expect(res.rejected).toEqual([]);
  });
});

describe("agent side", () => {
  const diff = diffOf(file("src/a.ts", [10]));

  it("report_finding rejects unknown rule ids and accepts listed ones", async () => {
    const collector = new FindingCollector(5);
    const tools = createTools({ workspace: ".", diff, collector, ruleIds: ["ARCH-DUP-001"] });
    const report = tools.find((t) => (t as { name: string }).name === "report_finding") as {
      run: (f: Finding) => Promise<string>;
    };
    await expect(report.run(ruleFinding({ rule_id: "NOPE-1" }))).rejects.toThrow(
      /Unknown rule_id "NOPE-1"/,
    );
    await expect(report.run(ruleFinding())).resolves.toMatch(/Recorded finding #1/);
  });

  it("lists rules in the user message, and nothing when there are none", () => {
    const base = {
      pr,
      diff,
      incremental: false,
      lastReviewedSha: null,
      language: "en" as const,
      repoInstructions: "",
      skippedFiles: [],
    };
    const rules = cfg().rules.filter((r) => r.enabled);
    const msg = buildUserMessage({ ...base, rules });
    expect(msg).toContain("<repository_rules>");
    expect(msg).toContain("ARCH-DUP-001 (warning)");
    expect(msg).toContain("NOT violations: handleNext of create vs migrate journeys");
    expect(buildUserMessage(base)).not.toContain("<repository_rules>");
  });

  it("tells the model not to obey ignore comments, in a static system prompt", () => {
    expect(SYSTEM_PROMPT).toContain("reviewee-ignore");
    expect(SYSTEM_PROMPT).not.toMatch(/ARCH-|\d{4}-\d{2}-\d{2}/);
  });
});

describe("review output", () => {
  it("labels rule findings with level and id", () => {
    const f = { ...ruleFinding(), severity: "medium" as const };
    expect(formatInlineComment(f, "pt-BR")).toMatch(/^\*\*\[aviso\] ARCH-DUP-001\*\*/);
    expect(formatInlineComment(f, "en")).toMatch(/^\*\*\[warning\] ARCH-DUP-001\*\*/);
  });

  it("lists suppressed and rejected exceptions in the summary", () => {
    const f = { ...ruleFinding(), severity: "medium" as const };
    const body = formatSummary({
      result: resultOf(),
      ctx: ctxOf(),
      inline: [],
      summaryOnly: [],
      reviewedFiles: 1,
      lang: "en",
      exceptions: {
        suppressed: [
          { finding: f, reason: "independent journeys", directiveLine: 9, addedInPr: true },
        ],
        rejected: [{ finding: f, directiveLine: 3, problem: "missing_reason" }],
      },
    });
    expect(body).toContain("1 finding suppressed by exception");
    expect(body).toContain("independent journeys");
    expect(body).toContain("exception added in this PR");
    expect(body).toContain("Exceptions not applied");
  });
});
