import { describe, expect, it } from "vitest";
import { messages } from "../src/i18n.js";

function shape(v: unknown): unknown {
  if (typeof v === "function") return "fn";
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x)]));
  }
  return typeof v;
}

describe("i18n", () => {
  it("has identical keys in both languages", () => {
    expect(shape(messages["pt-BR"])).toEqual(shape(messages.en));
  });

  it("formats parameterized strings", () => {
    expect(messages["pt-BR"].noIssues(3)).toBe("Nenhum problema encontrado em 3 arquivos.");
    expect(messages.en.noIssues(1)).toBe("No issues found in 1 file.");
    expect(messages.en.incrementalNote("abc1234")).toBe("Reviewed only the changes since abc1234.");
    expect(messages.en.footer("m", 2, 0.5, 12.4)).toBe("m · 2 requests · ~$0.50 · 12s");
  });
});
