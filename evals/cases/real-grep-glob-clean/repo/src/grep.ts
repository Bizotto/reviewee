import { execGit } from "./git.js";

const MAX_MATCHES = 100;

export const grepTool = {
  name: "grep",
  description:
    "Search the repository with a JavaScript-style regular expression. `path_glob` restricts " +
    "the search, e.g. 'src/**/*.ts' for every TypeScript file under src, at any depth.",
};

export async function grep(
  workspace: string,
  pattern: string,
  pathGlob?: string,
): Promise<string> {
  const args = ["grep", "-n", "-I", "-P", "-e", pattern];
  if (pathGlob) args.push("--", `:(glob)${pathGlob}`);
  const res = await execGit(args, workspace);
  if (res.code > 1) throw new Error(`grep failed: ${res.stderr.trim()}`);
  const lines = res.stdout.split("\n").filter(Boolean);
  if (lines.length === 0) return "No matches.";
  return lines.slice(0, MAX_MATCHES).join("\n");
}
