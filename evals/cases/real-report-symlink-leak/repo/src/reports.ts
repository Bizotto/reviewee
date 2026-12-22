import { glob, readFile } from "node:fs/promises";
import path from "node:path";

export interface ReportError {
  file: string;
  error: string;
}

/**
 * Reads the JSON reports in the pull request's checkout. Errors are listed in the public
 * review comment so the author can fix the report.
 */
export async function loadReports(
  workspace: string,
  pattern: string,
): Promise<{ reports: unknown[]; errors: ReportError[] }> {
  const reports: unknown[] = [];
  const errors: ReportError[] = [];
  for await (const file of glob(pattern, { cwd: workspace })) {
    try {
      reports.push(JSON.parse(await readFile(path.join(workspace, file), "utf8")));
    } catch (err) {
      errors.push({ file, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { reports, errors };
}
