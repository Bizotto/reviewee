import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTools, FindingCollector } from "../src/agent/tools.js";
import type { DiffFile, Finding, ParsedDiff } from "../src/types.js";

const exec = promisify(execFile);

function file(p: string, added: number[], context: number[] = []): DiffFile {
  return {
    path: p,
    status: "modified",
    additions: added.length,
    deletions: 0,
    binary: false,
    hunks: [
      {
        header: "@@ -1,1 +1,1 @@",
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        lines: [...added, ...context].map((n) => `+line ${n}`),
      },
    ],
    commentableLines: new Set([...added, ...context]),
    addedLines: new Set(added),
  };
}

let workspace: string;
let collector: FindingCollector;
const diff: ParsedDiff = { files: [file("src/a.ts", [2, 3, 20], [1])] };

function tool(name: string) {
  const t = createTools({ workspace, diff, collector }).find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  // biome-ignore lint/suspicious/noExplicitAny: test helper calling run directly
  return (input: any) => t.run(input) as Promise<string>;
}

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "ra-tools-"));
  collector = new FindingCollector(2);
  await mkdir(path.join(workspace, "src"));
  await writeFile(path.join(workspace, "src", "a.ts"), "const a = 1;\nfoo(a);\nconst b = 2;\n");
  await writeFile(
    path.join(workspace, "src", "big.ts"),
    Array.from({ length: 1000 }, (_, i) => `l${i + 1}`).join("\n"),
  );
  await writeFile(path.join(workspace, "README.md"), "foo bar\n");
  await writeFile(path.join(workspace, ".env"), "foo=secret\n");
  await mkdir(path.join(workspace, "node_modules"));
  await writeFile(path.join(workspace, "node_modules", "x.js"), "foo\n");
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

describe("tool order", () => {
  it("is fixed and strict", () => {
    const tools = createTools({ workspace, diff, collector });
    expect(tools.map((t) => t.name)).toEqual([
      "get_diff",
      "read_file",
      "grep",
      "list_dir",
      "report_finding",
    ]);
    for (const t of tools) expect((t as { strict?: boolean }).strict).toBe(true);
  });
});

describe("read_file", () => {
  it("returns numbered lines for a range", async () => {
    const out = await tool("read_file")({ path: "src/a.ts", start_line: 2, end_line: 3 });
    expect(out).toContain("   2| foo(a);");
    expect(out).toContain("   3| const b = 2;");
    expect(out).not.toContain("const a = 1");
  });

  it("clamps to 400 lines and reports total", async () => {
    const out = await tool("read_file")({ path: "src/big.ts" });
    expect(out).toContain("l400");
    expect(out).not.toContain("l401");
    expect(out).toMatch(/clamped to 400 lines/);
    expect(out).toContain("1000 lines");
  });

  it("rejects sandbox violations with a ToolError", async () => {
    await expect(tool("read_file")({ path: "../x" })).rejects.toThrow(/escapes/);
    await expect(tool("read_file")({ path: ".env" })).rejects.toThrow(/not allowed/);
  });
});

describe("list_dir", () => {
  it("lists sorted with trailing slash and hides .git", async () => {
    await mkdir(path.join(workspace, ".git"));
    const out = await tool("list_dir")({});
    const lines = out.split("\n");
    expect(lines).toContain("src/");
    expect(lines).toContain("README.md");
    expect(lines).not.toContain(".git/");
    expect(lines).toEqual([...lines].sort());
  });
});

describe("grep (fallback walker)", () => {
  it("finds matches, skips node_modules and secrets", async () => {
    const out = await tool("grep")({ pattern: "foo" });
    expect(out).toContain("src/a.ts:2:foo(a);");
    expect(out).toContain("README.md:1:foo bar");
    expect(out).not.toContain("node_modules");
    expect(out).not.toContain(".env");
  });

  it("honors path_glob and reports no matches", async () => {
    expect(await tool("grep")({ pattern: "foo", path_glob: "src/**" })).not.toContain("README");
    expect(await tool("grep")({ pattern: "zzzz" })).toBe("No matches.");
  });

  it("rejects invalid regex", async () => {
    await expect(tool("grep")({ pattern: "(" })).rejects.toThrow(/Invalid regex/);
  });
});

describe("grep (git)", () => {
  it("finds matches in a git repo", async (ctx) => {
    try {
      await exec("git", ["init", "-q"], { cwd: workspace });
      await exec("git", ["add", "-A"], { cwd: workspace });
    } catch {
      ctx.skip();
      return;
    }
    const out = await tool("grep")({ pattern: "foo\\(" });
    expect(out).toContain("src/a.ts:2:foo(a);");
    expect(out).not.toContain(".env");
    expect(await tool("grep")({ pattern: "zzzz" })).toBe("No matches.");
  });
});

describe.each(["git", "walker"])("grep patterns (%s)", (mode) => {
  beforeEach(async () => {
    await mkdir(path.join(workspace, "src", "deep"));
    await mkdir(path.join(workspace, "app", "[id]"), { recursive: true });
    await writeFile(path.join(workspace, "src", "deep", "b.tsx"), "const id42 = 1;\n");
    await writeFile(path.join(workspace, "src", "c.ts"), "const id7 = 1;\n");
    await writeFile(path.join(workspace, "app", "[id]", "page.tsx"), "const id9 = 1;\n");
    await writeFile(path.join(workspace, "root.ts"), "const id1 = 1;\n");
    if (mode === "git") {
      await exec("git", ["init", "-q"], { cwd: workspace });
      await exec("git", ["add", "-A"], { cwd: workspace });
    }
  });

  const files = async (path_glob?: string) =>
    (await tool("grep")({ pattern: "\\bid\\d+", path_glob }))
      .split("\n")
      .map((l) => l.split(":")[0])
      .sort();

  it("understands \\d and \\b", async () => {
    expect(await files()).toEqual(["app/[id]/page.tsx", "root.ts", "src/c.ts", "src/deep/b.tsx"]);
  });

  it.each([
    ["src/**/*.ts", ["src/c.ts"]],
    ["src/**/*.{ts,tsx}", ["src/c.ts", "src/deep/b.tsx"]],
    ["*.ts", ["root.ts", "src/c.ts"]],
    ["./src/", ["src/c.ts", "src/deep/b.tsx"]],
    ["src/c.ts", ["src/c.ts"]],
    ["app/[id]/page.tsx", ["app/[id]/page.tsx"]],
    ["app/[id]/*.tsx", ["app/[id]/page.tsx"]],
  ])("path_glob %s", async (glob, expected) => {
    expect(await files(glob)).toEqual(expected);
  });
});

describe("get_diff", () => {
  it("lists files", async () => {
    expect(await tool("get_diff")({})).toContain("src/a.ts");
  });

  it("rejects unknown path", async () => {
    await expect(tool("get_diff")({ path: "nope.ts" })).rejects.toThrow(/Changed files/);
  });
});

describe("report_finding", () => {
  const base: Finding = {
    path: "src/a.ts",
    line: 2,
    severity: "high",
    category: "bug",
    title: "t",
    failure_scenario: "s",
    confidence: "confirmed",
  };

  it("accepts a valid finding", async () => {
    expect(await tool("report_finding")(base)).toBe("Recorded finding #1");
    expect(collector.findings).toHaveLength(1);
  });

  it("rejects a file outside the diff, listing changed files", async () => {
    await expect(tool("report_finding")({ ...base, path: "src/other.ts" })).rejects.toThrow(
      /src\/a\.ts/,
    );
    expect(collector.findings).toHaveLength(0);
  });

  it("rejects a non-commentable line naming nearest valid lines", async () => {
    await expect(tool("report_finding")({ ...base, line: 19 })).rejects.toThrow(
      /Nearest valid lines: 20, 3, 2, 1/,
    );
  });

  it("caps at maxAccepted", async () => {
    await tool("report_finding")(base);
    await tool("report_finding")({ ...base, line: 3 });
    await expect(tool("report_finding")({ ...base, line: 1 })).rejects.toThrow(/limit/i);
    expect(collector.findings).toHaveLength(2);
  });
});
