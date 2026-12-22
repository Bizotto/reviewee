import { realpath, readFile } from "node:fs/promises";
import path from "node:path";

/** Resolves a repo-relative path to a real path inside `root`; throws if it escapes. */
export async function resolveInWorkspace(root: string, relPath: string): Promise<string> {
  const rootReal = await realpath(root);
  const real = await realpath(path.resolve(rootReal, relPath));
  const rel = path.relative(rootReal, real);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Path escapes the repository");
  }
  return real;
}

export async function readRepoFile(root: string, relPath: string): Promise<string> {
  return readFile(await resolveInWorkspace(root, relPath), "utf8");
}
