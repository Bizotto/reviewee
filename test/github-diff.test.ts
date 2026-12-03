import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { annotateWithLineNumbers, fileDiffText, parseUnifiedDiff } from "../src/github/diff.js";

const text = readFileSync(new URL("./fixtures/multi.diff", import.meta.url), "utf8");
const parsed = parseUnifiedDiff(text);
const get = (p: string) => {
  const f = parsed.files.find((x) => x.path === p);
  if (!f) throw new Error(`missing ${p}: ${parsed.files.map((x) => x.path).join(", ")}`);
  return f;
};
const sorted = (s: Set<number>) => [...s].sort((a, b) => a - b);

describe("parseUnifiedDiff", () => {
  it("finds all files", () => {
    expect(parsed.files.map((f) => f.path).sort()).toEqual([
      "added.ts",
      "café.txt",
      "crlf.txt",
      "gone.txt",
      "img.png",
      "mod.txt",
      "new-name.txt",
      "nonl.txt",
      "with space 2.txt",
    ]);
  });

  it("computes new-side line numbers for a modified file", () => {
    const f = get("mod.txt");
    expect(f.status).toBe("modified");
    expect(f.additions).toBe(4);
    expect(f.deletions).toBe(2);
    expect(sorted(f.addedLines)).toEqual([3, 8, 9, 10]);
    expect(sorted(f.commentableLines)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it("handles added files", () => {
    const f = get("added.ts");
    expect(f.status).toBe("added");
    expect(sorted(f.addedLines)).toEqual([1, 2, 3]);
    expect(f.hunks[0]?.oldLines).toBe(0);
  });

  it("handles deleted files using the old path", () => {
    const f = get("gone.txt");
    expect(f.status).toBe("removed");
    expect(f.deletions).toBe(2);
    expect(f.commentableLines.size).toBe(0);
  });

  it("handles renames with and without hunks", () => {
    const r = get("new-name.txt");
    expect(r.status).toBe("renamed");
    expect(r.previousPath).toBe("old-name.txt");
    expect(sorted(r.addedLines)).toEqual([3]);

    const bare = get("with space 2.txt");
    expect(bare.status).toBe("renamed");
    expect(bare.previousPath).toBe("with space.txt");
    expect(bare.hunks).toEqual([]);
  });

  it("flags binary files", () => {
    const f = get("img.png");
    expect(f.binary).toBe(true);
    expect(f.hunks).toEqual([]);
  });

  it("decodes quoted paths with octal escapes", () => {
    const f = get("café.txt");
    expect(f.status).toBe("modified");
    expect(sorted(f.addedLines)).toEqual([2]);
    expect(sorted(f.commentableLines)).toEqual([1, 2]);
  });

  it("ignores no-newline markers and omitted hunk counts", () => {
    const f = get("nonl.txt");
    expect(f.additions).toBe(2);
    expect(f.deletions).toBe(1);
    expect(sorted(f.addedLines)).toEqual([2, 3]);
    expect(f.hunks[0]?.lines).toEqual([" x", "-y", "+y", "+z"]);
    const one = get("café.txt");
    expect(one.hunks[0]).toMatchObject({ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2 });
  });

  it("handles CRLF content", () => {
    const f = get("crlf.txt");
    expect(sorted(f.addedLines)).toEqual([2]);
    expect(sorted(f.commentableLines)).toEqual([1, 2, 3]);
    expect(f.hunks[0]?.lines).toEqual([" one", "-two", "+TWO", " three"]);
    const crlfDiff = parseUnifiedDiff(text.replaceAll("\n", "\r\n"));
    expect(crlfDiff.files).toHaveLength(parsed.files.length);
    const mod = crlfDiff.files.find((x) => x.path === "mod.txt");
    expect(sorted(mod?.addedLines ?? new Set())).toEqual([3, 8, 9, 10]);
  });

  it("handles unquoted paths with spaces, git binary patches and /dev/null", () => {
    const d = parseUnifiedDiff(
      [
        "diff --git a/my dir/f x.ts b/my dir/f x.ts",
        "index 1..2 100644",
        "--- a/my dir/f x.ts\t",
        "+++ b/my dir/f x.ts\t",
        "@@ -5,2 +5,2 @@ function foo() {",
        " keep",
        "-old",
        "+new",
        "diff --git a/b.bin b/b.bin",
        "new file mode 100644",
        "index 0000000..1",
        "GIT binary patch",
        "literal 3",
        "Kc${N",
        "",
        "diff --git a/s.txt b/s.txt",
        "deleted file mode 100644",
        "--- a/s.txt",
        "+++ /dev/null",
        "@@ -1 +0,0 @@",
        "-bye",
        "",
      ].join("\n"),
    );
    expect(d.files.map((f) => [f.path, f.status, f.binary])).toEqual([
      ["my dir/f x.ts", "modified", false],
      ["b.bin", "added", true],
      ["s.txt", "removed", false],
    ]);
    expect([...(d.files[0]?.addedLines ?? [])]).toEqual([6]);
  });
});

describe("fileDiffText / annotateWithLineNumbers", () => {
  it("reconstructs a per-file diff", () => {
    const t = fileDiffText(get("new-name.txt"));
    expect(t.split("\n").slice(0, 3)).toEqual([
      "--- a/old-name.txt",
      "+++ b/new-name.txt",
      "@@ -1,6 +1,6 @@",
    ]);
    expect(fileDiffText(get("gone.txt"))).toContain("+++ /dev/null");
    expect(fileDiffText(get("added.ts"))).toContain("--- /dev/null");
  });

  it("annotates with new-side line numbers and blank gutter for removed lines", () => {
    const lines = annotateWithLineNumbers(get("mod.txt")).split("\n");
    expect(lines[0]).toBe("@@ -1,10 +1,12 @@");
    expect(lines).toContain("   3 + l3 changed");
    expect(lines).toContain("     - l3");
    expect(lines).toContain("   4   l4");
    expect(lines).toContain("  10 + l8c");
  });
});
