import { open, realpath, stat } from "node:fs/promises";
import path from "node:path";

export class SandboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxError";
  }
}

const SENSITIVE_BASENAME = [
  /^\.env(rc|\..*)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore|ppk)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /^\.(npmrc|netrc|pypirc|pgpass|htpasswd|git-credentials)$/i,
  // Exact names: source files such as credentials.ts stay readable.
  /^\.?credentials(\.json)?$/i,
];

const SENSITIVE_DIRS = new Set([".git", ".ssh", ".gnupg"]);
const SENSITIVE_PATH = /(^|\/)\.(kube\/config|docker\/config\.json)$/i;

/** True for repo-relative paths the agent must never see (.git, secrets). */
export function isBlockedPath(relPath: string): boolean {
  const segments = relPath.split(/[\\/]/).filter(Boolean);
  const base = segments[segments.length - 1] ?? "";
  return (
    segments.some((s) => SENSITIVE_DIRS.has(s)) ||
    SENSITIVE_BASENAME.some((re) => re.test(base)) ||
    SENSITIVE_PATH.test(segments.join("/"))
  );
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Nearest existing ancestor's realpath, joined with the remaining non-existent tail. */
async function realpathLenient(target: string): Promise<string> {
  let current = target;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = await realpath(current);
      return path.join(real, ...tail.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw new SandboxError("Cannot resolve path");
      const parent = path.dirname(current);
      if (parent === current) throw new SandboxError("Cannot resolve path");
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

/** Resolve a repo-relative path to an absolute real path inside `root`, or throw SandboxError. */
export async function resolveInWorkspace(root: string, relPath: string): Promise<string> {
  if (relPath.includes("\0")) throw new SandboxError("Invalid path");
  if (path.isAbsolute(relPath) || path.win32.isAbsolute(relPath)) {
    throw new SandboxError("Absolute paths are not allowed; use a repo-relative path");
  }
  const rootAbs = path.resolve(root);
  const abs = path.resolve(rootAbs, relPath);
  if (!isInside(rootAbs, abs)) throw new SandboxError("Path escapes the repository");

  if (isBlockedPath(path.relative(rootAbs, abs))) {
    throw new SandboxError("Access to this file is not allowed (sensitive file)");
  }

  let rootReal: string;
  try {
    rootReal = await realpath(rootAbs);
  } catch {
    throw new SandboxError("Workspace not found");
  }
  const real = await realpathLenient(abs);
  if (!isInside(rootReal, real)) throw new SandboxError("Path escapes the repository");
  // Re-check on the resolved path: a symlink may point at .git or a secret inside the repo.
  if (isBlockedPath(path.relative(rootReal, real))) {
    throw new SandboxError("Access to this file is not allowed (sensitive file)");
  }
  return real;
}

/** Read a UTF-8 text file; rejects oversized and binary files. */
export async function readTextFile(absPath: string, maxBytes = 1_000_000): Promise<string> {
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(absPath);
  } catch {
    throw new SandboxError("File not found");
  }
  if (!info.isFile()) throw new SandboxError("Not a regular file");
  if (info.size > maxBytes) {
    throw new SandboxError(`File too large (${info.size} bytes, limit ${maxBytes})`);
  }
  const fh = await open(absPath, "r");
  try {
    const buf = Buffer.alloc(info.size);
    const { bytesRead } = await fh.read(buf, 0, info.size, 0);
    const data = buf.subarray(0, bytesRead);
    if (data.subarray(0, 8192).includes(0)) throw new SandboxError("Binary file");
    return data.toString("utf8");
  } finally {
    await fh.close();
  }
}
