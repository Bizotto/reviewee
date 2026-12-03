import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";

describe("parseConfig", () => {
  it("returns defaults for null/empty", () => {
    for (const t of [null, "", "  \n"]) {
      const c = parseConfig(t, {});
      expect(c.model).toBe("claude-opus-5-5");
      expect(c.language).toBe("pt-BR");
      expect(c.gate).toEqual({ mode: "warn", min_severity: "high" });
    }
  });

  it("applies yaml values and overrides on top", () => {
    const c = parseConfig("model: m1\nmax_findings: 3\nlanguage: en\n", {
      model: "m2",
      effort: "low",
      max_findings: undefined,
    });
    expect(c.model).toBe("m2");
    expect(c.effort).toBe("low");
    expect(c.max_findings).toBe(3);
    expect(c.language).toBe("en");
  });

  it("ignores empty overrides", () => {
    const c = parseConfig("model: m1", { model: "", effort: "" });
    expect(c.model).toBe("m1");
    expect(c.effort).toBe("high");
  });

  it("rejects unknown keys", () => {
    expect(() => parseConfig("bogus: 1", {})).toThrow(/Invalid \.review-agent\.yml.*bogus/);
  });

  it("lists schema issue paths", () => {
    expect(() => parseConfig("gate:\n  mode: nope\n", {})).toThrow(/gate\.mode/);
  });

  it("rejects invalid yaml and non-mapping", () => {
    expect(() => parseConfig("a: [unclosed", {})).toThrow(/Invalid \.review-agent\.yml/);
    expect(() => parseConfig("- a\n- b", {})).toThrow(/mapping/);
  });
});
