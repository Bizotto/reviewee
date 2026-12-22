/** Scoring for the eval runner. No API calls here, so it is covered by `npm test`. */
import type { AgentResult, Finding, Triage, Verdict } from "../src/types.js";

export interface Expected {
  path: string;
  line: number;
  tolerance: number;
  note: string;
  /** When set, the finding must report this rule. */
  rule_id?: string;
  /** A second way to report the same problem: neither required nor a false positive. */
  optional?: boolean;
}

export interface ExpectedTriage {
  id: string;
  verdict: Verdict[];
  note: string;
}

export interface RunScore {
  case: string;
  status: AgentResult["status"];
  expected: number;
  found: number;
  matched: number;
  falsePositives: Finding[];
  missed: Expected[];
  triageExpected: number;
  triageWrong: { id: string; expected: Verdict[]; got: string; reason?: string }[];
  costUsd: number;
  costKnown: boolean;
  seconds: number;
}

export function scoreRun(args: {
  name: string;
  expected: Expected[];
  expectedTriage?: ExpectedTriage[];
  /** Findings a pull request would show. */
  findings: Finding[];
  triage?: Triage[];
  result: Pick<AgentResult, "status" | "estimatedCostUsd" | "costKnown">;
  seconds: number;
}): RunScore {
  const left = [...args.expected];
  const required = args.expected.filter((e) => !e.optional).length;
  const falsePositives: Finding[] = [];
  let optionalHits = 0;
  for (const f of args.findings) {
    const hits = left.filter(
      (e) =>
        e.path === f.path &&
        Math.abs(f.line - e.line) <= e.tolerance &&
        (e.rule_id === undefined || e.rule_id === f.rule_id),
    );
    const hit = hits.find((e) => !e.optional) ?? hits[0];
    if (!hit) {
      falsePositives.push(f);
      continue;
    }
    left.splice(left.indexOf(hit), 1);
    if (hit.optional) optionalHits++;
  }
  const missed = left.filter((e) => !e.optional);
  const triageExpected = args.expectedTriage ?? [];
  const triageWrong = triageExpected.flatMap((e) => {
    const got = args.triage?.find((t) => t.id === e.id);
    return got && e.verdict.includes(got.verdict)
      ? []
      : [{ id: e.id, expected: e.verdict, got: got?.verdict ?? "none", reason: got?.reason }];
  });
  return {
    case: args.name,
    status: args.result.status,
    expected: required,
    found: args.findings.length - optionalHits,
    matched: required - missed.length,
    falsePositives,
    missed,
    triageExpected: triageExpected.length,
    triageWrong,
    costUsd: args.result.estimatedCostUsd,
    costKnown: args.result.costKnown !== false,
    seconds: args.seconds,
  };
}

const sum = <T>(xs: T[], f: (x: T) => number) => xs.reduce((n, x) => n + f(x), 0);
const ratio = (a: number, b: number) => (b > 0 ? a / b : 1);

export interface Summary {
  runs: number;
  /** Runs that stopped early; their misses may say nothing about the model's judgment. */
  incomplete: number;
  recall: number;
  precision: number;
  falsePositivesPerRun: number;
  triageAccuracy: number;
  costPerRunUsd: number;
  totalCostUsd: number;
  costKnown: boolean;
  secondsPerRun: number;
}

export function summarize(runs: RunScore[]): Summary {
  const triage = sum(runs, (r) => r.triageExpected);
  const cost = sum(runs, (r) => r.costUsd);
  return {
    runs: runs.length,
    incomplete: runs.filter((r) => r.status !== "complete").length,
    recall: ratio(
      sum(runs, (r) => r.matched),
      sum(runs, (r) => r.expected),
    ),
    precision: ratio(
      sum(runs, (r) => r.matched),
      sum(runs, (r) => r.found),
    ),
    falsePositivesPerRun: sum(runs, (r) => r.falsePositives.length) / Math.max(runs.length, 1),
    triageAccuracy: ratio(triage - sum(runs, (r) => r.triageWrong.length), triage),
    costPerRunUsd: cost / Math.max(runs.length, 1),
    totalCostUsd: cost,
    costKnown: runs.every((r) => r.costKnown),
    secondsPerRun: sum(runs, (r) => r.seconds) / Math.max(runs.length, 1),
  };
}

/** Per case across repeats: how many runs got everything right, e.g. "2/3". */
export function passRates(runs: RunScore[]): Map<string, string> {
  const byCase = new Map<string, RunScore[]>();
  for (const r of runs) byCase.set(r.case, [...(byCase.get(r.case) ?? []), r]);
  const clean = (r: RunScore) =>
    r.status === "complete" &&
    r.missed.length + r.falsePositives.length + r.triageWrong.length === 0;
  return new Map(
    [...byCase].map(([name, rs]) => [name, `${rs.filter(clean).length}/${rs.length}`]),
  );
}
