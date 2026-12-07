import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runReview } from "../src/agent/run.js";
import { postProcess } from "../src/findings.js";
import { parseUnifiedDiff } from "../src/github/diff.js";
import { loadToolReports, selectForTriage } from "../src/tool-reports.js";
import { ConfigSchema, type Finding, type ReviewContext } from "../src/types.js";

const here = path.dirname(fileURLToPath(import.meta.url));

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<number> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error("ANTHROPIC_API_KEY is not set");
    return 1;
  }
  const only = arg("case");
  const model = arg("model");
  const effort = arg("effort");

  const casesDir = path.join(here, "cases");
  const names = (await readdir(casesDir, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && (!only || e.name === only))
    .map((e) => e.name)
    .sort();
  if (names.length === 0) {
    console.error(`No cases found${only ? ` matching "${only}"` : ""}`);
    return 1;
  }

  const rows: Array<Record<string, unknown>> = [];
  const totals = {
    expected: 0,
    found: 0,
    matched: 0,
    falsePositives: 0,
    cost: 0,
    triage: 0,
    triageCorrect: 0,
  };

  for (const name of names) {
    const dir = path.join(casesDir, name);
    const spec = JSON.parse(await readFile(path.join(dir, "case.json"), "utf8")) as {
      title: string;
      description: string;
      language: "en" | "pt-BR";
      /** Extra .review-agent.yml keys for this case, e.g. `rules`. */
      config?: Record<string, unknown>;
      expected: Array<{
        path: string;
        line: number;
        tolerance: number;
        note: string;
        /** When set, the finding must report this rule. */
        rule_id?: string;
      }>;
      /** Verdicts expected for the tool findings in reports/*.json. */
      expected_triage?: Array<{ id: string; verdict: string[]; note: string }>;
    };
    const diff = parseUnifiedDiff(await readFile(path.join(dir, "diff.patch"), "utf8"));
    const cfg = ConfigSchema.parse({
      ...(spec.config ?? {}),
      language: spec.language,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    });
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
    };
    const reports = await loadToolReports(dir, "reports/*.json");
    if (reports.errors.length) throw new Error(`${name}: ${JSON.stringify(reports.errors)}`);
    ctx.toolFindings = selectForTriage(reports.findings, diff, cfg).selected;

    const started = Date.now();
    const result = await runReview({
      ctx,
      cfg,
      workspace: path.join(dir, "repo"),
      apiKey,
      repoInstructions: "",
      log: (m) => console.error(`  [${name}] ${m}`),
    });
    const seconds = (Date.now() - started) / 1000;

    // Score what a PR would actually show: rule levels applied, unknown rules and
    // findings below min_severity dropped.
    const shown = postProcess(result.findings, ctx, cfg);
    const findings = [...shown.inline, ...shown.summaryOnly];

    const unmatched = [...spec.expected];
    const matchedFindings: Finding[] = [];
    const falsePositives: Finding[] = [];
    for (const f of findings) {
      const idx = unmatched.findIndex(
        (e) =>
          e.path === f.path &&
          Math.abs(f.line - e.line) <= e.tolerance &&
          (e.rule_id === undefined || e.rule_id === f.rule_id),
      );
      if (idx >= 0) {
        unmatched.splice(idx, 1);
        matchedFindings.push(f);
      } else {
        falsePositives.push(f);
      }
    }
    const triageExpected = spec.expected_triage ?? [];
    const triageWrong = triageExpected.flatMap((e) => {
      const got = result.triage?.find((t) => t.id === e.id);
      return got && e.verdict.includes(got.verdict)
        ? []
        : [{ id: e.id, expected: e.verdict, got: got?.verdict ?? "none", reason: got?.reason }];
    });
    totals.triage += triageExpected.length;
    totals.triageCorrect += triageExpected.length - triageWrong.length;

    const matched = spec.expected.length - unmatched.length;
    totals.expected += spec.expected.length;
    totals.found += findings.length;
    totals.matched += matched;
    totals.falsePositives += falsePositives.length;
    totals.cost += result.estimatedCostUsd;
    rows.push({
      case: name,
      status: result.status,
      expected: spec.expected.length,
      found: findings.length,
      matched,
      false_positives: falsePositives.length,
      triage: triageExpected.length
        ? `${triageExpected.length - triageWrong.length}/${triageExpected.length}`
        : "-",
      triageWrong,
      cost_usd: Number(result.estimatedCostUsd.toFixed(4)),
      seconds: Number(seconds.toFixed(1)),
      missed: unmatched,
      falsePositiveFindings: falsePositives,
      matchedFindings,
      summary: result.summary,
      usage: result.usage,
    });
  }

  console.table(
    rows.map((r) => ({
      case: r.case,
      status: r.status,
      expected: r.expected,
      found: r.found,
      matched: r.matched,
      false_pos: r.false_positives,
      triage: r.triage,
      cost_usd: r.cost_usd,
      seconds: r.seconds,
    })),
  );
  const recall = totals.expected > 0 ? totals.matched / totals.expected : 1;
  const precision = totals.found > 0 ? totals.matched / totals.found : 1;
  const fpPerCase = totals.falsePositives / names.length;
  const triageAcc = totals.triage > 0 ? totals.triageCorrect / totals.triage : 1;
  console.log(
    `triage_accuracy=${triageAcc.toFixed(2)} (${totals.triageCorrect}/${totals.triage}) ` +
      `recall=${recall.toFixed(2)} precision=${precision.toFixed(2)} false_positives_per_case=${fpPerCase.toFixed(2)} total_cost_usd=${totals.cost.toFixed(4)}`,
  );

  const resultsDir = path.join(here, "results");
  await mkdir(resultsDir, { recursive: true });
  const file = path.join(resultsDir, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await writeFile(
    file,
    JSON.stringify(
      {
        model: model ?? "default",
        effort: effort ?? "default",
        recall,
        precision,
        triageAccuracy: triageAcc,
        fpPerCase,
        totalCostUsd: totals.cost,
        cases: rows,
      },
      null,
      2,
    ),
  );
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
