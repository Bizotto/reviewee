import type { DiffFile, DiffHunk, FileStatus, ParsedDiff } from "../types.js";

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Decodes a git-quoted path (`"a/caf\303\251.txt"`); unquoted input is returned as-is. */
function unquote(s: string): string {
  if (!s.startsWith('"')) return s;
  const bytes: number[] = [];
  const enc = new TextEncoder();
  const escapes: Record<string, number> = {
    n: 10,
    t: 9,
    r: 13,
    '"': 34,
    "\\": 92,
    a: 7,
    b: 8,
    f: 12,
    v: 11,
  };
  let i = 1;
  while (i < s.length && s[i] !== '"') {
    const c = s[i] as string;
    if (c === "\\") {
      const next = s[i + 1] ?? "";
      const oct = /^[0-7]{1,3}/.exec(s.slice(i + 1, i + 4));
      if (oct) {
        bytes.push(Number.parseInt(oct[0], 8));
        i += 1 + oct[0].length;
      } else {
        bytes.push(escapes[next] ?? next.charCodeAt(0));
        i += 2;
      }
    } else {
      bytes.push(...enc.encode(c));
      i += 1;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** Reads one possibly-quoted token from the start of `s`; returns [raw token, rest]. */
function takeQuoted(s: string): [string, string] {
  if (!s.startsWith('"')) return [s, ""];
  let i = 1;
  while (i < s.length && s[i] !== '"') i += s[i] === "\\" ? 2 : 1;
  return [s.slice(0, i + 1), s.slice(i + 1).trimStart()];
}

/** Splits the `a/X b/Y` part of a `diff --git` line. */
function parseGitHeader(rest: string): { a: string; b: string } {
  if (rest.startsWith('"')) {
    const [first, remaining] = takeQuoted(rest);
    return { a: stripPrefix(unquote(first)), b: stripPrefix(unquote(remaining)) };
  }
  // Unquoted: try every " b/" split; prefer the one where both sides are the same path.
  let fallback: { a: string; b: string } | null = null;
  for (let i = rest.indexOf(" "); i !== -1; i = rest.indexOf(" ", i + 1)) {
    const left = rest.slice(0, i);
    const right = rest.slice(i + 1);
    if (!right.startsWith("b/") && !right.startsWith('"')) continue;
    const pair = { a: stripPrefix(left), b: stripPrefix(unquote(right)) };
    if (pair.a === pair.b) return pair;
    fallback ??= pair;
  }
  return fallback ?? { a: stripPrefix(rest), b: stripPrefix(rest) };
}

function stripPrefix(p: string): string {
  return p.startsWith("a/") || p.startsWith("b/") ? p.slice(2) : p;
}

/** Path from a `--- ` / `+++ ` line; null for /dev/null. Drops the trailing tab git adds for spaces. */
function parseMarkerPath(raw: string): string | null {
  const text = raw.startsWith('"') ? takeQuoted(raw)[0] : raw.replace(/\t.*$/, "");
  const p = unquote(text);
  return p === "/dev/null" ? null : stripPrefix(p);
}

interface Draft {
  headerA: string;
  headerB: string;
  oldMarker?: string | null;
  newMarker?: string | null;
  renameFrom?: string;
  renameTo?: string;
  isNew: boolean;
  isDeleted: boolean;
  binary: boolean;
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
  commentable: Set<number>;
  added: Set<number>;
}

function finalize(d: Draft): DiffFile {
  const oldPath = d.renameFrom ?? (d.oldMarker ? d.oldMarker : d.headerA);
  const newPath = d.renameTo ?? (d.newMarker ? d.newMarker : d.headerB);
  const isNew = d.isNew || d.oldMarker === null;
  const isDeleted = d.isDeleted || d.newMarker === null;
  let status: FileStatus = "modified";
  if (isNew) status = "added";
  else if (isDeleted) status = "removed";
  else if (d.renameFrom !== undefined || oldPath !== newPath) status = "renamed";

  const file: DiffFile = {
    path: isDeleted ? oldPath : newPath,
    status,
    additions: d.additions,
    deletions: d.deletions,
    binary: d.binary,
    hunks: d.hunks,
    commentableLines: d.commentable,
    addedLines: d.added,
  };
  if (status === "renamed") file.previousPath = oldPath;
  return file;
}

export function parseUnifiedDiff(text: string): ParsedDiff {
  const files: DiffFile[] = [];
  let cur: Draft | null = null;
  let hunk: DiffHunk | null = null;
  let oldLeft = 0;
  let newLeft = 0;
  let newLine = 0;

  const flush = () => {
    if (cur) files.push(finalize(cur));
    cur = null;
    hunk = null;
  };

  for (const line of text.split("\n")) {
    const l = line.endsWith("\r") ? line.slice(0, -1) : line;

    // Inside a hunk body: consume exactly the advertised number of lines.
    if (cur && hunk && (oldLeft > 0 || newLeft > 0)) {
      if (l.startsWith("\\")) continue;
      const mark = l[0] ?? " "; // an empty line is a context line whose space was stripped
      if (mark === "+") {
        cur.additions++;
        cur.added.add(newLine);
        cur.commentable.add(newLine);
        newLine++;
        newLeft--;
      } else if (mark === "-") {
        cur.deletions++;
        oldLeft--;
      } else {
        cur.commentable.add(newLine);
        newLine++;
        oldLeft--;
        newLeft--;
      }
      hunk.lines.push(mark === "+" || mark === "-" ? l : ` ${l.slice(1)}`);
      continue;
    }

    if (l.startsWith("diff --git ")) {
      flush();
      const { a, b } = parseGitHeader(l.slice("diff --git ".length));
      cur = {
        headerA: a,
        headerB: b,
        isNew: false,
        isDeleted: false,
        binary: false,
        hunks: [],
        additions: 0,
        deletions: 0,
        commentable: new Set(),
        added: new Set(),
      };
      continue;
    }
    if (!cur) continue;

    const m = HUNK_RE.exec(l);
    if (m) {
      const oldLines = m[2] === undefined ? 1 : Number(m[2]);
      const newLines = m[4] === undefined ? 1 : Number(m[4]);
      hunk = {
        header: l,
        oldStart: Number(m[1]),
        oldLines,
        newStart: Number(m[3]),
        newLines,
        lines: [],
      };
      cur.hunks.push(hunk);
      oldLeft = oldLines;
      newLeft = newLines;
      newLine = hunk.newStart;
    } else if (l.startsWith("new file mode")) cur.isNew = true;
    else if (l.startsWith("deleted file mode")) cur.isDeleted = true;
    else if (l.startsWith("rename from ")) cur.renameFrom = unquote(l.slice(12));
    else if (l.startsWith("rename to ")) cur.renameTo = unquote(l.slice(10));
    else if (l.startsWith("Binary files ") || l.startsWith("GIT binary patch")) cur.binary = true;
    else if (l.startsWith("--- ") && cur.hunks.length === 0)
      cur.oldMarker = parseMarkerPath(l.slice(4));
    else if (l.startsWith("+++ ") && cur.hunks.length === 0)
      cur.newMarker = parseMarkerPath(l.slice(4));
  }
  flush();
  return { files };
}

function sidePath(file: DiffFile, side: "old" | "new"): string {
  if (side === "old")
    return file.status === "added" ? "/dev/null" : `a/${file.previousPath ?? file.path}`;
  return file.status === "removed" ? "/dev/null" : `b/${file.path}`;
}

/** Readable per-file diff: `---`/`+++` header plus the raw hunks. */
export function fileDiffText(file: DiffFile): string {
  const out = [`--- ${sidePath(file, "old")}`, `+++ ${sidePath(file, "new")}`];
  if (file.binary) out.push("Binary file differs");
  for (const h of file.hunks) out.push(h.header, ...h.lines);
  return out.join("\n");
}

/**
 * Hunks with the new-side line number in a left gutter (blank for removed lines), so the
 * model can report correct line numbers: `  42 + const x = 1;` / `     - old`.
 */
export function annotateWithLineNumbers(file: DiffFile): string {
  let maxLine = 0;
  for (const h of file.hunks) maxLine = Math.max(maxLine, h.newStart + h.newLines);
  const width = Math.max(4, String(maxLine).length);
  const blank = " ".repeat(width);
  const out: string[] = [];
  for (const h of file.hunks) {
    out.push(h.header);
    let n = h.newStart;
    for (const line of h.lines) {
      const mark = line[0] ?? " ";
      const body = line.slice(1);
      if (mark === "-") out.push(`${blank} - ${body}`);
      else out.push(`${String(n++).padStart(width)} ${mark} ${body}`);
    }
  }
  return out.join("\n");
}

/**
 * Restrict an incremental diff (last reviewed commit → head) to what is part of
 * the pull request. If the base branch was merged into the PR, the delta also
 * carries those upstream changes; they are not the author's and GitHub would
 * reject review comments on them. Both diffs number lines on the same head
 * version, so intersecting the line sets is enough.
 */
export function restrictToPullRequest(delta: ParsedDiff, full: ParsedDiff): ParsedDiff {
  const inPr = new Map(full.files.map((f) => [f.path, f]));
  const files: DiffFile[] = [];
  for (const f of delta.files) {
    const prFile = inPr.get(f.path);
    if (!prFile) continue;
    const keep = (n: number) => prFile.commentableLines.has(n);
    const commentableLines = new Set([...f.commentableLines].filter(keep));
    if (commentableLines.size === 0 && !f.binary) continue;
    files.push({
      ...f,
      commentableLines,
      addedLines: new Set([...f.addedLines].filter(keep)),
    });
  }
  return { files };
}
