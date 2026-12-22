/** Keeps eval cases honest without calling the API: config, patch and expectations agree. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "../src/github/diff.js";
import { loadToolReports, selectForTriage } from "../src/tool-reports.js";
import { ConfigSchema } from "../src/types.js";

const CASES = path.resolve("evals/cases");

describe.each(readdirSync(CASES))("eval case %s", (name) => {
  const dir = path.join(CASES, name);
  const spec = JSON.parse(readFileSync(path.join(dir, "case.json"), "utf8"));
  const diff = parseUnifiedDiff(readFileSync(path.join(dir, "diff.patch"), "utf8"));

  it("has a valid config and a non-empty diff whose files exist in repo/", () => {
    const cfg = ConfigSchema.parse({ ...(spec.config ?? {}), language: spec.language });
    expect(diff.files.length).toBeGreaterThan(0);
    for (const f of diff.files) expect(existsSync(path.join(dir, "repo", f.path))).toBe(true);
    for (const e of spec.expected) {
      if (e.rule_id) expect(cfg.rules.map((r) => r.id)).toContain(e.rule_id);
    }
  });

  it("expects findings only on commentable diff lines", () => {
    for (const e of spec.expected) {
      const file = diff.files.find((f) => f.path === e.path);
      expect(file, `${e.path} not in diff`).toBeDefined();
      expect(file?.commentableLines.has(e.line), `${e.path}:${e.line}`).toBe(true);
    }
  });

  it("has readable reports and expects verdicts only for selected tool findings", async () => {
    const expected: { id: string; verdict: string[] }[] = spec.expected_triage ?? [];
    const reports = await loadToolReports(dir, "reports/*.json");
    expect(reports.errors).toEqual([]);
    const cfg = ConfigSchema.parse({ ...(spec.config ?? {}), language: spec.language });
    const selected = selectForTriage(reports.findings, diff, cfg).selected.map((f) => f.id);
    for (const e of expected) {
      expect(selected).toContain(e.id);
      expect(e.verdict.length).toBeGreaterThan(0);
    }
  });
});
