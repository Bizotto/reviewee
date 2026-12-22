import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { BetaRunnableTool } from "@anthropic-ai/sdk/lib/tools/BetaRunnableTool";
import { transformJSONSchema } from "@anthropic-ai/sdk/lib/transform-json-schema";
import { ToolError } from "@anthropic-ai/sdk/resources/beta/messages";
import { braceExpand, minimatch } from "minimatch";
import { z } from "zod";
import { annotateWithLineNumbers } from "../github/diff.js";
import {
  type Finding,
  FindingSchema,
  type ParsedDiff,
  type ToolFinding,
  type Triage,
  TriageSchema,
} from "../types.js";
import { isBlockedPath, readTextFile, resolveInWorkspace, SandboxError } from "./sandbox.js";

const MAX_DIFF_CHARS = 60_000;
const MAX_READ_LINES = 400;
const MAX_GREP_MATCHES = 100;
const MAX_DIR_ENTRIES = 200;
const MAX_WALK_FILE_BYTES = 1_000_000;

export class FindingCollector {
  findings: Finding[] = [];
  private readonly maxAccepted: number;

  // No parameter properties: evals run this file under node's type stripping.
  constructor(maxAccepted: number) {
    this.maxAccepted = maxAccepted;
  }

  add(f: Finding): void {
    if (this.findings.length >= this.maxAccepted) {
      throw new ToolError(
        `Finding limit reached (${this.maxAccepted}). Stop reporting; the most important findings are already recorded. Finish with your summary.`,
      );
    }
    this.findings.push(f);
  }
}

/** Verdicts on tool findings, one per id; a later call for the same id replaces the earlier one. */
export class TriageCollector {
  private readonly byId = new Map<string, Triage>();

  get verdicts(): Triage[] {
    return [...this.byId.values()];
  }

  set(t: Triage): void {
    this.byId.set(t.id, t);
  }
}

/** Run a sandbox-guarded step and convert SandboxError into a model-visible ToolError. */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof SandboxError) throw new ToolError(err.message);
    throw err;
  }
}

function withLineNumbers(lines: string[], first: number): string {
  const width = String(first + lines.length - 1).length;
  return lines.map((l, i) => `${String(first + i).padStart(Math.max(width, 4))}| ${l}`).join("\n");
}

function truncateOutput(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const cut = text.lastIndexOf("\n", maxChars);
  const kept = text.slice(0, cut > 0 ? cut : maxChars);
  const remaining = text.slice(kept.length).split("\n").length - 1;
  return `${kept}\n[truncated: ${remaining} more lines — call read_file for the rest]`;
}

function execGit(
  args: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd, timeout: 10_000, maxBuffer: 2 * 1024 * 1024, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (!err) return resolve({ code: 0, stdout, stderr });
        const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
        if (typeof e.code === "number") return resolve({ code: e.code, stdout, stderr });
        if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          return resolve({ code: 0, stdout: String(stdout ?? ""), stderr });
        }
        reject(err);
      },
    );
  });
}

/**
 * Normalizes the model's path_glob so `git grep` and the walker match the same files, the way
 * the model expects: braces expand, a pattern without a slash matches at any depth, `**` spans
 * zero or more directories, brackets are literal (`app/[id]/page.tsx`), and a plain path is a
 * file or a whole directory.
 */
function expandGlob(glob: string): { pattern: string; literal: boolean }[] {
  return braceExpand(glob.replace(/^\.\//, "").replace(/\/$/, "")).map((g) =>
    /[*?]/.test(g)
      ? { pattern: (g.includes("/") ? g : `**/${g}`).replace(/[[\]]/g, "\\$&"), literal: false }
      : { pattern: g, literal: true },
  );
}

function matchesGlobs(rel: string, globs: ReturnType<typeof expandGlob>): boolean {
  return globs.some(({ pattern, literal }) =>
    literal
      ? pattern === "." || rel === pattern || rel.startsWith(`${pattern}/`)
      : minimatch(rel, pattern, { dot: true }),
  );
}

async function walkGrep(
  root: string,
  re: RegExp,
  globs: ReturnType<typeof expandGlob> | undefined,
): Promise<string[]> {
  const out: string[] = [];
  const skip = new Set([".git", "node_modules", "dist"]);
  async function walk(dir: string): Promise<void> {
    if (out.length > MAX_GREP_MATCHES) return;
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (out.length > MAX_GREP_MATCHES) return;
      const abs = path.join(dir, e.name);
      const rel = path.relative(root, abs).split(path.sep).join("/");
      if (e.isDirectory()) {
        if (!skip.has(e.name)) await walk(abs);
      } else if (e.isFile()) {
        if (isBlockedPath(rel) || (globs && !matchesGlobs(rel, globs))) continue;
        let text: string;
        try {
          const info = await stat(abs);
          if (info.size > MAX_WALK_FILE_BYTES) continue;
          text = await readTextFile(abs, MAX_WALK_FILE_BYTES);
        } catch {
          continue;
        }
        const lines = text.split("\n");
        for (let i = 0; i < lines.length && out.length <= MAX_GREP_MATCHES; i++) {
          if (re.test(lines[i] as string)) out.push(`${rel}:${i + 1}:${lines[i]}`);
        }
      }
    }
  }
  await walk(root);
  return out;
}

export interface ToolDeps {
  workspace: string;
  diff: ParsedDiff;
  collector: FindingCollector;
  /** IDs of enabled repository rules; report_finding rejects any other rule_id. */
  ruleIds?: string[];
  /** Tool findings to triage; classify_tool_finding is only offered when there are some. */
  toolFindings?: ToolFinding[];
  triage?: TriageCollector;
}

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous tool inputs, as the SDK types them
export function createTools(deps: ToolDeps): BetaRunnableTool<any>[] {
  const { workspace, diff, collector } = deps;
  const ruleIds = new Set(deps.ruleIds ?? []);

  const getDiff = betaZodTool({
    name: "get_diff",
    description:
      "Show the diff under review. Without `path`, lists every changed file with its status and +/- line counts. With `path`, returns that file's hunks with new-file line numbers in a left gutter (removed lines have a blank gutter); only lines with a number can carry a finding. Output is capped at about 60k characters.",
    inputSchema: z.object({
      path: z.string().optional().describe("Repo-relative path of a changed file"),
    }),
    strict: true,
    run: async ({ path: p }) => {
      if (!p) {
        if (diff.files.length === 0) return "No changed files.";
        return diff.files
          .map(
            (f) =>
              `${f.status.padEnd(8)} ${f.path}${f.previousPath ? ` (from ${f.previousPath})` : ""}  +${f.additions} -${f.deletions}${f.binary ? " [binary]" : ""}`,
          )
          .join("\n");
      }
      const file = diff.files.find((f) => f.path === p);
      if (!file) {
        throw new ToolError(
          `"${p}" is not in the diff. Changed files:\n${diff.files.map((f) => f.path).join("\n")}`,
        );
      }
      if (file.binary) return "Binary file; no textual diff.";
      return truncateOutput(annotateWithLineNumbers(file), MAX_DIFF_CHARS);
    },
  });

  const readFile = betaZodTool({
    name: "read_file",
    description:
      "Read a text file from the checked-out repository (the PR head), with line numbers. Use it to see the context around a change: callers, definitions, types, tests. Returns at most 400 lines per call; use start_line/end_line (1-based, inclusive) to page. Cannot read .git, secrets (.env, keys), binary files or files over 1 MB.",
    inputSchema: z.object({
      path: z.string().describe("Repo-relative file path"),
      start_line: z.number().int().min(1).optional().describe("First line to return (default 1)"),
      end_line: z.number().int().min(1).optional().describe("Last line to return, inclusive"),
    }),
    strict: true,
    run: async ({ path: p, start_line, end_line }) => {
      const text = await guarded(async () => readTextFile(await resolveInWorkspace(workspace, p)));
      const all = text.split("\n");
      if (all[all.length - 1] === "") all.pop();
      const total = all.length;
      const start = start_line ?? 1;
      if (start > total && total > 0)
        throw new ToolError(`start_line ${start} is beyond the end of the file (${total} lines)`);
      let end = Math.min(end_line ?? total, total);
      if (end < start) throw new ToolError("end_line must be >= start_line");
      let note = "";
      if (end - start + 1 > MAX_READ_LINES) {
        end = start + MAX_READ_LINES - 1;
        note = `\n[clamped to ${MAX_READ_LINES} lines; file has ${total} lines — call again with start_line=${end + 1} for more]`;
      }
      if (total === 0) return "[empty file]";
      return `${withLineNumbers(all.slice(start - 1, end), start)}${note}\n[lines ${start}-${end} of ${total}]`;
    },
  });

  const grep = betaZodTool({
    name: "grep",
    description:
      "Search the repository with a regular expression (JavaScript/Perl syntax: \\d, \\w, \\b, lookaheads; one line per match as path:line:text). Use it to find callers, definitions and other usages of a symbol touched by the diff. Optional `path_glob` restricts files (e.g. 'src/**/*.ts', '*.{ts,tsx}' at any depth, or a directory). Returns at most 100 matches; binary files and secrets are skipped.",
    inputSchema: z.object({
      pattern: z.string().min(1).describe("Regular expression, JavaScript/Perl syntax"),
      path_glob: z.string().optional().describe("Glob limiting which files are searched"),
    }),
    strict: true,
    run: async ({ pattern, path_glob }) => {
      let re: RegExp;
      try {
        re = new RegExp(pattern);
      } catch (err) {
        throw new ToolError(`Invalid regex: ${(err as Error).message}`);
      }
      if (
        path_glob &&
        (path_glob.startsWith(":") || path_glob.startsWith("/") || path_glob.includes(".."))
      ) {
        throw new ToolError("Invalid path_glob; use a relative glob like 'src/**/*.ts'");
      }
      const globs = path_glob ? expandGlob(path_glob) : undefined;
      let lines: string[] | null = null;
      try {
        // -P, not -E: POSIX regexes have no \d and would silently match nothing.
        const args = ["grep", "-n", "-I", "-P", "--no-color", "-e", pattern];
        if (globs) {
          args.push("--", ...globs.map((g) => `:(${g.literal ? "literal" : "glob"})${g.pattern}`));
        }
        const res = await execGit(args, workspace);
        if (res.code === 0) lines = res.stdout.split("\n").filter(Boolean);
        else if (res.code === 1) lines = [];
        else if (!/not a git repository|Perl-compatible/i.test(res.stderr)) {
          throw new ToolError(
            `grep failed: ${res.stderr.trim().slice(0, 300) || `exit ${res.code}`}`,
          );
        }
      } catch (err) {
        if (err instanceof ToolError) throw err;
        // git missing or timed out: fall through to the walker unless it was a timeout
        if ((err as { killed?: boolean }).killed)
          throw new ToolError("grep timed out; use a narrower pattern or path_glob");
      }
      if (lines === null) lines = await walkGrep(workspace, re, globs);
      lines = lines.filter((l) => !isBlockedPath(l.split(":", 1)[0] ?? ""));
      if (lines.length === 0) return "No matches.";
      const shown = lines
        .slice(0, MAX_GREP_MATCHES)
        .map((l) => (l.length > 300 ? `${l.slice(0, 300)}…` : l));
      const more =
        lines.length > MAX_GREP_MATCHES
          ? `\n[truncated: showing first ${MAX_GREP_MATCHES} matches; narrow the pattern or path_glob]`
          : "";
      return shown.join("\n") + more;
    },
  });

  const listDir = betaZodTool({
    name: "list_dir",
    description:
      "List the entries of a directory in the repository (directories end with '/'). Without `path` lists the repository root. Returns at most 200 entries, sorted; .git is hidden.",
    inputSchema: z.object({
      path: z.string().optional().describe("Repo-relative directory path (default: root)"),
    }),
    strict: true,
    run: async ({ path: p }) => {
      const abs = await guarded(() => resolveInWorkspace(workspace, p && p !== "" ? p : "."));
      let entries: import("node:fs").Dirent[];
      try {
        entries = await readdir(abs, { withFileTypes: true });
      } catch {
        throw new ToolError(`Cannot list "${p ?? "."}": not a directory`);
      }
      const names = entries
        .filter((e) => e.name !== ".git")
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
        .sort();
      const shown = names.slice(0, MAX_DIR_ENTRIES);
      if (shown.length === 0) return "[empty directory]";
      return (
        shown.join("\n") +
        (names.length > shown.length
          ? `\n[truncated: ${names.length - shown.length} more entries]`
          : "")
      );
    },
  });

  const reportFinding = betaZodTool({
    name: "report_finding",
    description:
      "Record one defect found in the diff. Call once per distinct problem, after you verified it with read_file/grep. `path` must be a changed file and `line` a line of the current diff (added or context line, as shown by get_diff); other lines are rejected. Requires a concrete failure_scenario. Use `suggestion` only for an exact drop-in replacement of that line. Set `rule_id` only for violations of a listed repository rule.",
    inputSchema: FindingSchema,
    strict: true,
    run: async (finding) => {
      const file = diff.files.find((f) => f.path === finding.path);
      if (!file) {
        throw new ToolError(
          `"${finding.path}" is not a changed file in this diff. Changed files:\n${diff.files.map((f) => f.path).join("\n")}`,
        );
      }
      if (!file.commentableLines.has(finding.line)) {
        const nearest = [...file.commentableLines]
          .sort((a, b) => Math.abs(a - finding.line) - Math.abs(b - finding.line) || a - b)
          .slice(0, 5);
        throw new ToolError(
          `Line ${finding.line} of ${finding.path} is not part of the current diff. You can only comment on lines of the diff. Nearest valid lines: ${nearest.join(", ") || "none"}. Call report_finding again with one of these.`,
        );
      }
      if (finding.rule_id !== undefined && !ruleIds.has(finding.rule_id)) {
        throw new ToolError(
          ruleIds.size === 0
            ? "This repository defines no rules; omit rule_id."
            : `Unknown rule_id "${finding.rule_id}". Valid IDs: ${[...ruleIds].join(", ")}. Omit rule_id for defects outside these rules.`,
        );
      }
      collector.add(finding);
      return `Recorded finding #${collector.findings.length}`;
    },
  });

  // Strict tools reject keywords such as minLength/maxLength/minimum, which
  // betaZodTool sends as-is. transformJSONSchema moves them into descriptions;
  // the Zod schema still enforces them when the runner parses each call.
  // biome-ignore lint/suspicious/noExplicitAny: heterogeneous tool inputs, as the SDK types them
  const tools: BetaRunnableTool<any>[] = [getDiff, readFile, grep, listDir, reportFinding];

  const toolFindings = new Map((deps.toolFindings ?? []).map((f) => [f.id, f]));
  const triage = deps.triage;
  if (toolFindings.size > 0 && triage) {
    tools.push(
      betaZodTool({
        name: "classify_tool_finding",
        description:
          "Record your verdict on one finding from a deterministic tool listed in the user message. Read the code at its location and at every related location first. Use confirmed only for a real problem you traced in the code, false_positive when the tool matched something that is not a problem (for example code that looks alike but has different responsibilities), uncertain when the code does not settle it, accepted when the code or docs show the choice is deliberate and justified. Call it once per listed finding; calling again for the same id replaces the verdict.",
        inputSchema: TriageSchema,
        strict: true,
        run: async (t) => {
          if (!toolFindings.has(t.id)) {
            throw new ToolError(
              `Unknown tool finding id "${t.id}". Valid ids: ${[...toolFindings.keys()].join(", ")}`,
            );
          }
          triage.set(t);
          const left = [...toolFindings.keys()].filter(
            (id) => !triage.verdicts.some((v) => v.id === id),
          );
          return left.length === 0
            ? "Recorded. Every tool finding has a verdict."
            : `Recorded. ${left.length} tool finding(s) still without a verdict: ${left.join(", ")}`;
        },
      }),
    );
  }
  return tools.map((tool) =>
    "input_schema" in tool
      ? {
          ...tool,
          input_schema: transformJSONSchema(tool.input_schema) as typeof tool.input_schema,
        }
      : tool,
  );
}
