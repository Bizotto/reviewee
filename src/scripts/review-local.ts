/**
 * Run the reviewer against a real PR from your machine.
 *
 *   GITHUB_TOKEN=... ANTHROPIC_API_KEY=... npm run review:local -- \
 *     --repo owner/name --pr 12 --workspace ../name [--post] [--model ...] [--effort ...]
 *     [--tool-reports <glob of CI-force-arq JSON or SARIF reports, relative to the workspace>]
 *
 * Without --post it is a dry run: nothing is written to GitHub and the
 * review summary is printed. The workspace must be a checkout of the PR head.
 */
import { parseArgs } from "node:util";
import { getOctokit } from "@actions/github";
import { reviewPullRequest } from "../pipeline.js";

const { values } = parseArgs({
  options: {
    repo: { type: "string" },
    pr: { type: "string" },
    workspace: { type: "string", default: "." },
    config: { type: "string", default: ".review-agent.yml" },
    model: { type: "string" },
    effort: { type: "string" },
    "tool-reports": { type: "string" },
    post: { type: "boolean", default: false },
  },
});

const [owner, repo] = (values.repo ?? "").split("/");
const number = Number.parseInt(values.pr ?? "", 10);
const token = process.env.GITHUB_TOKEN;
const apiKey = process.env.ANTHROPIC_API_KEY;

if (!owner || !repo || Number.isNaN(number) || !token || !apiKey) {
  console.error(
    "Usage: GITHUB_TOKEN=... ANTHROPIC_API_KEY=... npm run review:local -- " +
      "--repo owner/name --pr <number> --workspace <path> [--post]",
  );
  process.exit(2);
}

const outcome = await reviewPullRequest({
  octokit: getOctokit(token),
  owner,
  repo,
  number,
  workspace: values.workspace ?? ".",
  apiKey,
  configPath: values.config ?? ".review-agent.yml",
  overrides: { model: values.model, effort: values.effort },
  toolReports: values["tool-reports"],
  dryRun: !values.post,
  log: (msg) => console.error(`[review-agent] ${msg}`),
});

if (outcome.kind === "skipped") {
  console.log(`Skipped: ${outcome.reason}`);
} else {
  console.log(outcome.summaryMarkdown);
  for (const f of outcome.inline) {
    console.log(`\n--- ${f.path}:${f.line} [${f.severity}] ${f.title}\n${f.failure_scenario}`);
  }
  if (outcome.reviewUrl) console.log(`\nPosted: ${outcome.reviewUrl}`);
}
