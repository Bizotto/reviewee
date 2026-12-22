import { describe, expect, it } from "vitest";
import { fingerprint, postProcess } from "../src/findings.js";
import { cfg, ctxOf, diffOf, file, finding } from "./helpers.js";

describe("fingerprint", () => {
  it("is 16 hex chars and stable under rewording of digits/punctuation/case", () => {
    const a = fingerprint(
      finding({ title: 'Null deref on "items[0]" when list is empty (line 12)' }),
    );
    const b = fingerprint(finding({ title: "null deref on items when  list is empty, line 99" }));
    expect(a).toMatch(/^[a-f0-9]{16}$/);
    expect(a).toBe(b);
  });

  it("differs by path, category and words", () => {
    const base = finding();
    expect(fingerprint({ ...base, path: "x.ts" })).not.toBe(fingerprint(base));
    expect(fingerprint({ ...base, category: "security" })).not.toBe(fingerprint(base));
    expect(fingerprint({ ...base, title: "Other thing" })).not.toBe(fingerprint(base));
  });
});

describe("postProcess", () => {
  const ctx = ctxOf({
    diff: diffOf(file("src/a.ts", [1, 2, 3, 4, 5]), file("src/b.ts", [10, 11])),
  });

  it("drops below min_severity and files not in diff", () => {
    const r = postProcess(
      [finding({ severity: "low" }), finding({ path: "other.ts", title: "x" })],
      ctx,
      cfg(),
    );
    expect(r.inline).toEqual([]);
    expect(r.dropped.map((d) => d.reason)).toEqual(["below min_severity", "file not in diff"]);
  });

  it("dedupes in batch keeping the more severe", () => {
    const r = postProcess(
      [
        finding({ severity: "medium", title: "Same bug 1" }),
        finding({ severity: "critical", title: "same bug 2", line: 3 }),
      ],
      ctx,
      cfg(),
    );
    expect(r.inline).toHaveLength(1);
    expect(r.inline[0]?.severity).toBe("critical");
    expect(r.dropped).toHaveLength(1);
    expect(r.dropped[0]?.reason).toBe("duplicate");
  });

  it("dedupes against existing comments", () => {
    const f = finding();
    const r = postProcess(
      [f],
      { ...ctx, existingComments: [{ id: 1, path: f.path, line: 5, fingerprint: fingerprint(f) }] },
      cfg(),
    );
    expect(r.inline).toEqual([]);
    expect(r.dropped[0]?.reason).toBe("already reported");
  });

  it("dedupes a reworded title on the same line, but not a more severe finding", () => {
    const comment = {
      id: 1,
      path: "src/a.ts",
      line: 5,
      fingerprint: "0".repeat(16),
      meta: { target: "bug", severity: "high" as const, gated: true },
    };
    const run = (f: object, c = comment) =>
      postProcess([finding(f)], { ...ctx, existingComments: [c] }, cfg()).inline.length;
    expect(run({ title: "Crashes when the list is empty" })).toBe(0);
    expect(run({ title: "Drops every row", severity: "critical" })).toBe(1);
    expect(run({ title: "Other problem", category: "security" })).toBe(1);
    expect(run({ title: "Other problem", line: 4 })).toBe(1);
  });

  it("reports again when the commented code changed, unless the thread was resolved", () => {
    const f = finding();
    const outdated = { id: 1, path: f.path, line: null, fingerprint: fingerprint(f) };
    const run = (c: object) =>
      postProcess([f], { ...ctx, existingComments: [{ ...outdated, ...c }] }, cfg()).inline.length;
    expect(run({})).toBe(1);
    expect(run({ resolved: true })).toBe(0);
  });

  it("never drops a finding that fails the check for lack of room", () => {
    const rules = [{ id: "R-1", level: "warning", blocking: true, description: "d" }];
    const fs = [
      finding({ title: "plain bug" }),
      finding({ title: "violation one", rule_id: "R-1" }),
      finding({ title: "violation two", rule_id: "R-1", line: 4 }),
    ];
    const gate = { mode: "fail", min_severity: "critical" };
    const r = postProcess(fs, ctx, cfg({ max_findings: 1, rules, gate }));
    expect(r.inline.map((f) => f.title)).toEqual(["violation two"]);
    expect(r.summaryOnly.map((f) => f.title)).toEqual(["violation one"]);
    expect(r.dropped.map((d) => d.finding.title)).toEqual(["plain bug"]);
  });

  it("sorts by severity, confidence, path, line", () => {
    const mk = (title: string, o: object) => finding({ title, ...o });
    const r = postProcess(
      [
        mk("a", { severity: "medium", line: 1 }),
        mk("b", { severity: "high", confidence: "likely", line: 1 }),
        mk("c", { severity: "high", confidence: "confirmed", path: "src/b.ts", line: 10 }),
        mk("d", { severity: "high", confidence: "confirmed", line: 4 }),
        mk("e", { severity: "high", confidence: "confirmed", line: 2 }),
        mk("f", { severity: "critical", line: 5 }),
      ],
      ctx,
      cfg(),
    );
    expect(r.inline.map((f) => f.title)).toEqual(["f", "e", "d", "c", "b", "a"]);
  });

  it("caps at max_findings", () => {
    const fs = ["alpha", "beta", "gamma", "delta"].map((t) => finding({ title: t }));
    const r = postProcess(fs, ctx, cfg({ max_findings: 2 }));
    expect(r.inline).toHaveLength(2);
    expect(r.dropped.filter((d) => d.reason === "over max_findings")).toHaveLength(2);
  });

  it("splits inline vs summaryOnly by commentable line", () => {
    const r = postProcess(
      [finding({ line: 5, title: "in" }), finding({ line: 99, title: "out" })],
      ctx,
      cfg(),
    );
    expect(r.inline.map((f) => f.title)).toEqual(["in"]);
    expect(r.summaryOnly.map((f) => f.title)).toEqual(["out"]);
  });
});
