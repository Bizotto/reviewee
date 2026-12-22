/**
 * Reports from deterministic tools, normalized into ToolFinding for the agent to triage.
 *
 * Supported formats:
 * - CI-force-arq / Architecture Guard JSON (`reports/architecture/<project>/<check>.json`):
 *   `{ project, check, findings: [{ rule, code, severity, file, line, endLine, message, hint, fingerprint }] }`.
 *   Other copies of a duplicated block come from `occurrences: [{ file, start, end }]` when
 *   present, or are parsed from the "Também em: a.ts:1-20, b.ts:3-25." hint.
 * - SARIF 2.1.0 (`{ version, runs: [{ tool, results }] }`), which ESLint, jscpd and most
 *   analyzers can emit.
 *
 * Report contents are produced by tools that may run on PR code, so every field is treated
 * as untrusted: paths must be repo-relative and texts are capped.
 */
import { createHash } from "node:crypto";
import { glob as fsGlob, readFile } from "node:fs/promises";
import path from "node:path";
import type { Config, ParsedDiff, ToolFinding, ToolLevel, ToolLocation } from "./types.js";

const MAX_TEXT = 1000;
const MAX_RELATED = 10;

export interface LoadedReports {
  findings: ToolFinding[];
  /** Files that could not be read or parsed, with the reason. */
  errors: { file: string; error: string }[];
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const int = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
const cap = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}…` : s);

/** Repo-relative POSIX path, or undefined when the path is absolute or escapes the repo. */
export function safeRelPath(raw: string | undefined, workspace?: string): string | undefined {
  if (!raw) return undefined;
  let p = raw.replace(/^file:\/\//, "").replaceAll("\\", "/");
  if (workspace && path.isAbsolute(p)) {
    const rel = path.relative(workspace, p);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
    p = rel.replaceAll("\\", "/");
  }
  p = path.posix.normalize(p).replace(/^\.\//, "");
  if (p === "." || p.startsWith("../") || p === ".." || path.posix.isAbsolute(p)) return undefined;
  if (p.includes("\0")) return undefined;
  return p;
}

function hashId(...parts: (string | number | undefined)[]): string {
  return createHash("sha256")
    .update(parts.map((x) => String(x ?? "")).join("\n"))
    .digest("hex")
    .slice(0, 16);
}

// ---------------------------------------------------------------------------
// CI-force-arq
// ---------------------------------------------------------------------------

const ARCH_LEVEL: Record<string, ToolLevel> = { error: "error", warn: "warning", info: "info" };

/** "Também em: a.ts:1-20, b/c.ts:3-25." → locations. */
export function parseAlsoIn(hint: string | undefined): ToolLocation[] {
  const m = hint ? /(?:Também em|Also in):\s*([^\n]+?)\.(?:\s|$)/.exec(hint) : null;
  if (!m?.[1]) return [];
  const out: ToolLocation[] = [];
  for (const item of m[1].split(/,\s*/)) {
    const loc = /^(.+?):(\d+)(?:-(\d+))?$/.exec(item.trim());
    const p = safeRelPath(loc?.[1]);
    if (loc && p) {
      out.push({
        path: p,
        startLine: Number(loc[2]),
        endLine: loc[3] ? Number(loc[3]) : undefined,
      });
    }
  }
  return out;
}

function parseArchReport(report: Json): ToolFinding[] {
  const check = str(report.check) ?? "architecture";
  const project = str(report.project);
  const tool = `ci-force-arq/${check}`;
  const out: ToolFinding[] = [];
  for (const f of Array.isArray(report.findings) ? report.findings : []) {
    if (!isObj(f)) continue;
    const file = safeRelPath(str(f.file));
    const level = ARCH_LEVEL[str(f.severity) ?? ""];
    const ruleId = str(f.code) ?? str(f.rule);
    if (!file || !level || !ruleId) continue;
    const hint = str(f.hint);
    const structured = Array.isArray(f.occurrences)
      ? f.occurrences.filter(isObj).flatMap((o) => {
          const p = safeRelPath(str(o.file));
          return p ? [{ path: p, startLine: int(o.start), endLine: int(o.end) }] : [];
        })
      : [];
    const related = (structured.length ? structured : parseAlsoIn(hint)).slice(0, MAX_RELATED);
    const line = int(f.line);
    const message = cap(str(f.message) ?? ruleId);
    out.push({
      id: str(f.fingerprint) ?? hashId(tool, project, ruleId, file, line, message),
      tool: project ? `${tool} (${project})` : tool,
      ruleId,
      level,
      location: { path: file, startLine: line, endLine: int(f.endLine) },
      message,
      hint: hint ? cap(hint) : undefined,
      related,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// SARIF 2.1.0
// ---------------------------------------------------------------------------

const SARIF_LEVEL: Record<string, ToolLevel> = {
  error: "error",
  warning: "warning",
  note: "info",
  none: "info",
};

function sarifLocation(loc: unknown, workspace?: string): ToolLocation | undefined {
  const phys = isObj(loc) && isObj(loc.physicalLocation) ? loc.physicalLocation : undefined;
  const artifact = phys && isObj(phys.artifactLocation) ? phys.artifactLocation : undefined;
  const p = safeRelPath(str(artifact?.uri), workspace);
  if (!p) return undefined;
  const region = phys && isObj(phys.region) ? phys.region : undefined;
  return { path: p, startLine: int(region?.startLine), endLine: int(region?.endLine) };
}

function firstValue(v: unknown): string | undefined {
  return isObj(v) ? Object.values(v).map(str).find(Boolean) : undefined;
}

function parseSarif(report: Json, workspace?: string): ToolFinding[] {
  const out: ToolFinding[] = [];
  for (const run of Array.isArray(report.runs) ? report.runs : []) {
    if (!isObj(run)) continue;
    const driver = isObj(run.tool) && isObj(run.tool.driver) ? run.tool.driver : undefined;
    const tool = str(driver?.name) ?? "sarif";
    for (const r of Array.isArray(run.results) ? run.results : []) {
      if (!isObj(r)) continue;
      const location = Array.isArray(r.locations)
        ? sarifLocation(r.locations[0], workspace)
        : undefined;
      const ruleId = str(r.ruleId) ?? (isObj(r.rule) ? str(r.rule.id) : undefined);
      if (!location || !ruleId) continue;
      const message = cap((isObj(r.message) ? str(r.message.text) : undefined) ?? ruleId);
      const related = (Array.isArray(r.relatedLocations) ? r.relatedLocations : [])
        .map((l) => sarifLocation(l, workspace))
        .filter((l): l is ToolLocation => !!l)
        .slice(0, MAX_RELATED);
      out.push({
        id:
          firstValue(r.partialFingerprints) ??
          firstValue(r.fingerprints) ??
          hashId(tool, ruleId, location.path, location.startLine, message),
        tool,
        ruleId,
        level: SARIF_LEVEL[str(r.level) ?? "warning"] ?? "warning",
        location,
        message,
        related,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Loading and selection
// ---------------------------------------------------------------------------

/** Normalizes one parsed report. Throws on an unknown format. */
export function parseToolReport(report: unknown, workspace?: string): ToolFinding[] {
  if (isObj(report) && Array.isArray(report.runs) && str(report.version)?.startsWith("2.")) {
    return parseSarif(report, workspace);
  }
  if (isObj(report) && Array.isArray(report.findings)) return parseArchReport(report);
  throw new Error("unknown report format (expected SARIF 2.x or CI-force-arq JSON)");
}

/** Reads every report matching `pattern` (relative to the workspace). Duplicate ids are kept once. */
export async function loadToolReports(workspace: string, pattern: string): Promise<LoadedReports> {
  const result: LoadedReports = { findings: [], errors: [] };
  const seen = new Set<string>();
  const files: string[] = [];
  for await (const f of fsGlob(pattern, { cwd: workspace })) files.push(f);
  for (const file of files.sort()) {
    try {
      const json: unknown = JSON.parse(await readFile(path.join(workspace, file), "utf8"));
      for (const f of parseToolReport(json, workspace)) {
        if (seen.has(f.id)) continue;
        seen.add(f.id);
        result.findings.push(f);
      }
    } catch (err) {
      result.errors.push({ file, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}

const LEVEL_ORDER: Record<ToolLevel, number> = { error: 0, warning: 1, info: 2 };

/**
 * Tool findings worth the agent's time: a triaged level, in a file of the reviewed diff
 * (the agent may read anything, but only this PR's findings are its business), capped.
 */
export function selectForTriage(
  findings: ToolFinding[],
  diff: ParsedDiff,
  cfg: Pick<Config, "tool_reports">,
): { selected: ToolFinding[]; skipped: { finding: ToolFinding; reason: string }[] } {
  const inDiff = new Set(diff.files.map((f) => f.path));
  const levels = new Set(cfg.tool_reports.triage);
  const skipped: { finding: ToolFinding; reason: string }[] = [];
  const candidates: ToolFinding[] = [];
  for (const f of findings) {
    if (!levels.has(f.level)) skipped.push({ finding: f, reason: `level ${f.level} not triaged` });
    else if (!inDiff.has(f.location.path)) skipped.push({ finding: f, reason: "file not in diff" });
    else candidates.push(f);
  }
  candidates.sort(
    (a, b) =>
      LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] ||
      a.location.path.localeCompare(b.location.path) ||
      (a.location.startLine ?? 0) - (b.location.startLine ?? 0),
  );
  const max = cfg.tool_reports.max_findings;
  for (const f of candidates.slice(max)) skipped.push({ finding: f, reason: "over max_findings" });
  return { selected: candidates.slice(0, max), skipped };
}
