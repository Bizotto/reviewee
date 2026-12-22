import { minimatch } from "minimatch";
import type { Config, DiffFile, ParsedDiff } from "./types.js";

const BINARY_EXTS = [
  "png", "jpg", "jpeg", "gif", "webp", "ico", "bmp", "svgz", "avif",
  "woff", "woff2", "ttf", "otf", "eot",
  "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "jar",
  "pdf",
]; // biome-ignore format: compact list

/** Skip reason of files left out by max_diff_lines; a later run reviews them. */
export const TOO_LARGE = "diff too large";

export const DEFAULT_IGNORE: string[] = [
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "poetry.lock",
  "Gemfile.lock",
  "composer.lock",
  "go.sum",
  "**/dist/**",
  "**/build/**",
  "**/vendor/**",
  "**/node_modules/**",
  "**/*.min.js",
  "**/*.min.css",
  "**/*.map",
  "**/*.snap",
  "**/*.generated.*",
  "**/*.pb.go",
  ...BINARY_EXTS.map((e) => `**/*.${e}`),
];

function matches(path: string, glob: string): boolean {
  return minimatch(path, glob, { dot: true, nocase: true, matchBase: !glob.includes("/") });
}

const CODE_EXT =
  /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|c|h|cc|cpp|hpp|cs|swift|scala|sh|sql|vue|svelte)$/i;
const CONFIG_EXT = /\.(ya?ml|json|toml)$/i;
const DOC_EXT = /\.(md|mdx|txt|rst)$/i;
const TEST_PATH = /(\.test\.|\.spec\.|(^|\/)__tests__\/|(^|\/)tests?\/)/;

/**
 * Risk score used to pick which files to keep when the diff exceeds the budget.
 * Base by kind: source code 100, config (yml/json/toml) 50, docs 10, other 30.
 * Test files get half of their base (they matter less than the code they test).
 * Plus min(additions, 200) / 10 (up to +20): more new code, more room for bugs.
 */
function riskScore(f: DiffFile): number {
  let base = 30;
  if (CODE_EXT.test(f.path)) base = 100;
  else if (CONFIG_EXT.test(f.path)) base = 50;
  else if (DOC_EXT.test(f.path)) base = 10;
  if (TEST_PATH.test(f.path)) base /= 2;
  return base + Math.min(f.additions, 200) / 10;
}

export function filterDiff(
  diff: ParsedDiff,
  cfg: Config,
): { diff: ParsedDiff; skipped: { path: string; reason: string }[] } {
  const skipped: { path: string; reason: string }[] = [];
  const kept: DiffFile[] = [];

  for (const f of diff.files) {
    if (f.status === "removed") {
      skipped.push({ path: f.path, reason: "deleted" });
      continue;
    }
    if (f.binary) {
      skipped.push({ path: f.path, reason: "binary" });
      continue;
    }
    const glob = [...DEFAULT_IGNORE, ...cfg.ignore].find((g) => matches(f.path, g));
    if (glob) {
      skipped.push({ path: f.path, reason: `ignored by pattern ${glob}` });
      continue;
    }
    kept.push(f);
  }

  const size = (f: DiffFile) => f.additions + f.deletions;
  const total = kept.reduce((n, f) => n + size(f), 0);
  if (total <= cfg.max_diff_lines) return { diff: { files: kept }, skipped };

  const ranked = [...kept].sort(
    (a, b) => riskScore(b) - riskScore(a) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
  const keep = new Set<DiffFile>();
  let used = 0;
  for (const f of ranked) {
    if (keep.size === 0 || used + size(f) <= cfg.max_diff_lines) {
      keep.add(f);
      used += size(f);
    }
  }
  for (const f of ranked) {
    if (!keep.has(f)) skipped.push({ path: f.path, reason: TOO_LARGE });
  }
  return { diff: { files: kept.filter((f) => keep.has(f)) }, skipped };
}
