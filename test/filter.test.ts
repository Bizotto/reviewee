import { describe, expect, it } from "vitest";
import { DEFAULT_IGNORE, filterDiff } from "../src/filter.js";
import { cfg, diffOf, file } from "./helpers.js";

const sized = (path: string, additions: number, extra = {}) =>
  file(path, [], { additions, deletions: 0, ...extra });

describe("filterDiff", () => {
  it("drops deleted, binary and ignored files with reasons", () => {
    const d = diffOf(
      sized("src/a.ts", 3),
      sized("gone.ts", 0, { status: "removed" }),
      sized("img.dat", 0, { binary: true }),
      sized("web/package-lock.json", 100),
      sized("pkg/dist/x.js", 5),
      sized("logo.PNG", 1),
      sized("docs/skip.md", 2),
      sized("a/b/c.min.js", 2),
    );
    const out = filterDiff(d, cfg({ ignore: ["docs/**"] }));
    expect(out.diff.files.map((f) => f.path)).toEqual(["src/a.ts"]);
    expect(out.skipped.find((x) => x.path === "logo.PNG")?.reason).toContain("*.png");
    const reasons = Object.fromEntries(out.skipped.map((s) => [s.path, s.reason]));
    expect(reasons["gone.ts"]).toBe("deleted");
    expect(reasons["img.dat"]).toBe("binary");
    expect(reasons["web/package-lock.json"]).toBe("ignored by pattern package-lock.json");
    expect(reasons["pkg/dist/x.js"]).toBe("ignored by pattern **/dist/**");
    expect(reasons["docs/skip.md"]).toBe("ignored by pattern docs/**");
    expect(reasons["a/b/c.min.js"]).toContain("min.js");
  });

  it("DEFAULT_IGNORE lists lockfiles", () => {
    expect(DEFAULT_IGNORE).toContain("go.sum");
  });

  it("keeps everything within budget", () => {
    const d = diffOf(sized("a.ts", 50), sized("b.ts", 50));
    const out = filterDiff(d, cfg({ max_diff_lines: 100 }));
    expect(out.diff.files).toHaveLength(2);
    expect(out.skipped).toEqual([]);
  });

  it("ranks by risk when over budget: code > config > docs, tests lower", () => {
    const d = diffOf(
      sized("README.md", 100),
      sized("src/x.test.ts", 100),
      sized("config.yml", 100),
      sized("src/x.ts", 100),
      sized("src/y.ts", 100),
    );
    const out = filterDiff(d, cfg({ max_diff_lines: 250 }));
    expect(out.diff.files.map((f) => f.path)).toEqual(["src/x.ts", "src/y.ts"]);
    const tooLarge = out.skipped.filter((s) => s.reason === "diff too large").map((s) => s.path);
    expect(tooLarge.sort()).toEqual(["README.md", "config.yml", "src/x.test.ts"]);
  });

  it("always keeps the top file even if it alone exceeds budget; tie-break by path", () => {
    const d = diffOf(sized("b.ts", 500), sized("a.ts", 500));
    const out = filterDiff(d, cfg({ max_diff_lines: 100 }));
    expect(out.diff.files.map((f) => f.path)).toEqual(["a.ts"]);
    expect(out.skipped).toEqual([{ path: "b.ts", reason: "diff too large" }]);
  });
});
