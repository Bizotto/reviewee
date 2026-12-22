import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runReview } from "../src/agent/run.js";
import { postProcess } from "../src/findings.js";
import { parseUnifiedDiff } from "../src/github/diff.js";
import { loadToolReports, selectForTriage } from "../src/tool-reports.js";
import { ConfigSchema, type ReviewContext } from "../src/types.js";
import {
  type Expected,
  type ExpectedTriage,
  passRates,
  type RunScore,
  scoreRun,
  summarize,
} from "./score.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const casesDir = path.join(here, "cases");

/** One model and effort under test; undefined means the default of the config schema. */
interface Setup {
  model?: string;
  effort?: string;
}

async function runCase(name: string, setup: Setup, apiKey: string): Promise<RunScore> {
  const dir = path.join(casesDir, name);
  const spec = JSON.parse(await readFile(path.join(dir, "case.json"), "utf8")) as {
    title: string;
    description: string;
    language: "en" | "pt-BR";
    /** Extra .review-agent.yml keys for this case, e.g. `rules`. */
    config?: Record<string, unknown>;
    expected: Expected[];
    /** Verdicts expected for the tool findings in reports/*.json. */
    expected_triage?: ExpectedTriage[];
  };
  const diff = parseUnifiedDiff(await readFile(path.join(dir, "diff.patch"), "utf8"));
  const cfg = ConfigSchema.parse({
    ...(spec.config ?? {}),
    language: spec.language,
    ...(setup.model ? { model: setup.model } : {}),
    ...(setup.effort ? { effort: setup.effort } : {}),
  });
  const reports = await loadToolReports(dir, "reports/*.json");
  if (reports.errors.length) throw new Error(`${name}: ${JSON.stringify(reports.errors)}`);
  const ctx: ReviewContext = {
    pr: {
      owner: "eval",
      repo: name,
      number: 1,
      title: spec.title,
      body: spec.description,
      author: "eval-author",
      baseSha: "0".repeat(40),
      headSha: "1".repeat(40),
      draft: false,
      fromFork: false,
      labels: [],
    },
    diff,
    incremental: false,
    lastReviewedSha: null,
    existingComments: [],
    skippedFiles: [],
    toolFindings: selectForTriage(reports.findings, diff, cfg).selected,
  };

  const result = await runReview({
    ctx,
    cfg,
    workspace: path.join(dir, "repo"),
    apiKey,
    repoInstructions: "",
    log: (m) => console.error(`  [${name}] ${m}`),
  });
  // Score what a PR would actually show: rule levels applied, unknown rules and
  // findings below min_severity dropped.
  const shown = postProcess(result.findings, ctx, cfg);
  return scoreRun({
    name,
    expected: spec.expected,
    expectedTriage: spec.expected_triage,
    findings: [...shown.inline, ...shown.summaryOnly],
    triage: result.triage,
    result,
    seconds: result.durationMs / 1000,
  });
}

/** Runs `jobs` with at most `limit` at a time, keeping their order in the result. */
async function pool<T>(jobs: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = [];
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < jobs.length; i = next++) {
      results[i] = await (jobs[i] as () => Promise<T>)();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker));
  return results;
}

const list = (v: string | undefined): (string | undefined)[] =>
  v
    ? v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [undefined];

function positiveInt(flag: string, value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${flag} must be a positive integer`);
  return n;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      case: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      repeat: { type: "string", default: "1" },
      concurrency: { type: "string", default: "4" },
      "dry-run": { type: "boolean", default: false },
    },
  });
  const repeat = positiveInt("repeat", values.repeat);
  const concurrency = positiveInt("concurrency", values.concurrency);
  const only = values.case;
  const names = (await readdir(casesDir, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && (!only || e.name === only))
    .map((e) => e.name)
    .sort();
  if (names.length === 0) {
    console.error(`No cases found${only ? ` matching "${only}"` : ""}`);
    return 1;
  }
  const setups: Setup[] = list(values.model).flatMap((model) =>
    list(values.effort).map((effort) => ({ model, effort })),
  );
  const label = (s: Setup) => `${s.model ?? "default model"} / ${s.effort ?? "default effort"}`;

  console.log(
    `${names.length} case(s) x ${repeat} repeat(s) x ${setups.length} setup(s) = ` +
      `${names.length * repeat * setups.length} billed review(s): ${setups.map(label).join(", ")}`,
  );
  if (values["dry-run"]) return 0;
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error("ANTHROPIC_API_KEY is not set");
    return 1;
  }

  const report: { setup: string; summary: ReturnType<typeof summarize>; runs: RunScore[] }[] = [];
  for (const setup of setups) {
    const jobs = names.flatMap((name) =>
      Array.from({ length: repeat }, () => () => runCase(name, setup, apiKey)),
    );
    const runs = await pool(jobs, concurrency);
    report.push({ setup: label(setup), summary: summarize(runs), runs });
  }

  // One row per case and one column per setup: the share of runs with no miss, no false
  // positive and no wrong verdict.
  const rates = report.map((r) => passRates(r.runs));
  console.table(
    Object.fromEntries(
      names.map((n) => [
        n,
        Object.fromEntries(report.map((r, i) => [r.setup, rates[i]?.get(n) ?? "-"])),
      ]),
    ),
  );
  console.table(
    Object.fromEntries(
      report.map(({ setup, summary: s }) => [
        setup,
        {
          recall: s.recall.toFixed(2),
          precision: s.precision.toFixed(2),
          false_pos_per_run: s.falsePositivesPerRun.toFixed(2),
          triage_accuracy: s.triageAccuracy.toFixed(2),
          cost_per_run: s.costKnown ? `$${s.costPerRunUsd.toFixed(3)}` : "unknown",
          total_cost: s.costKnown ? `$${s.totalCostUsd.toFixed(2)}` : "unknown",
          seconds_per_run: s.secondsPerRun.toFixed(0),
          incomplete: `${s.incomplete}/${s.runs}`,
        },
      ]),
    ),
  );

  const resultsDir = path.join(here, "results");
  await mkdir(resultsDir, { recursive: true });
  const file = path.join(resultsDir, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await writeFile(file, JSON.stringify({ repeat, setups: report }, null, 2));
  console.log(`wrote ${file}`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
