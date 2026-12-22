# review-agent

A GitHub Action that reviews pull requests with Claude. It reads the diff, explores the repository with read-only tools to understand the context, and posts a review with inline comments on the lines that have real bugs.

- **Bugs, not style.** Each finding must describe a concrete failure scenario. Formatting, naming and "consider adding tests" are out of scope.
- **Only the current diff.** It comments only on lines the PR changed and doesn't flag pre-existing issues.
- **Never blocks merge by default.** Findings are posted as a `COMMENT` review plus warning annotations, and the check stays green unless you opt in to `gate.mode: fail`.
- **Incremental.** New pushes are reviewed as a delta since the last reviewed commit, and comments already posted are not repeated. A review that stops early doesn't count as reviewed: the next run covers that code again.
- **Portuguese or English** comments (`language: pt-BR` by default).

## Usage

1. Add an Anthropic API key as a repository secret named `ANTHROPIC_API_KEY`.
2. Add `.github/workflows/review.yml`:

```yaml
name: Claude Review

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

permissions:
  contents: read
  pull-requests: write

concurrency:
  group: claude-review-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  review:
    if: ${{ !github.event.pull_request.draft }}
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ github.event.pull_request.head.sha }}
      - uses: Bizotto/reviewee@v1
        with:
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
```

Check out `head.sha`, not the default merge commit, so the files the agent reads match the line numbers in the diff.

### Inputs

| Input               | Default             | Description                                                                            |
| ------------------- | ------------------- | -------------------------------------------------------------------------------------- |
| `anthropic_api_key` | (required)          | Anthropic API key                                                                      |
| `github_token`      | `github.token`      | Token used to read the PR and post the review                                          |
| `model`             | from config         | Overrides `model`                                                                      |
| `effort`            | from config         | Overrides `effort`                                                                     |
| `max_findings`      | from config         | Overrides `max_findings`                                                               |
| `tool_reports`      | (none)              | Glob of tool reports to triage (SARIF or CI-force-arq JSON), relative to the workspace |
| `config_path`       | `.review-agent.yml` | Config file location                                                                   |

Outputs: `findings_count`, `review_url`.

### Configuration

Optional. Put a `.review-agent.yml` in the repository; see [`.review-agent.example.yml`](.review-agent.example.yml) for every key and its default. The file is read from the PR's **base** commit, as is an optional `REVIEW.md` with free-form review guidance, so a pull request can't change its own review rules.

Skip a single PR by adding the `skip-review` label.

### Large pull requests

Above `max_diff_lines`, the riskiest files are reviewed first and the summary says how many are left. The next run (a new push, or re-running the job) picks up the rest. When GitHub refuses to serve the whole diff (over 20,000 lines or 300 files), the action rebuilds it from the file list; files GitHub sends no diff for are listed as skipped.

### Gate

`gate.mode: fail` makes the check fail when there are gated findings: built-in findings at or above `gate.min_severity`, and confirmed violations of `blocking` rules. A gated finding stays open across re-runs and new pushes until one of these happens:

- the commented line changes and the new code is reviewed without finding it again;
- someone resolves the conversation on the pull request (re-run the job to update the check);
- a [justified exception](#justified-exceptions) covers it;
- the configuration in the base branch no longer gates it.

Anyone who can resolve conversations or set the `skip-review` label can therefore clear the gate. It is a safety net for the team, not a barrier against its own members.

### Repository rules (opt-in)

Out of the box the agent only looks for bugs. A repository can also ask it to check its own rules: architecture, responsibilities, conventions that need context, the kind of judgment that ESLint, TypeScript or a duplication counter can't make. Repositories without `rules` keep exactly the default behavior.

```yaml
rules:
  - id: ARCH-DUP-001 # uppercase letters, digits and dashes
    level: warning # error | warning | info  (impact, set by you, not by the model)
    blocking: false # may a confirmed violation fail the check? independent of level
    protected: false # true = can't be suppressed with reviewee-ignore
    description: >
      Duplicated logic that carries the same business responsibility.
    exclusions:
      - Independent business flows that only share structure
      - Framework boilerplate and similar imports
    examples:
      valid: [handleNext of the create and migrate journeys]
      invalid: [The same discount calculation in two pricing modules]
```

- **Level** sets how a finding is shown: `error` and `warning` are inline comments, `info` goes to the summary only. The model's own severity is ignored for rule findings, and `min_severity` doesn't apply to them.
- **Blocking** is separate from level. A rule finding enters the gate only when the rule has `blocking: true` _and_ the model marked the violation `confirmed`. A `likely` finding never blocks. The gate then follows `gate.mode` (`warn` by default, `fail` to fail the check).
- Rules are read from the base commit, like the rest of the config. Consider a `CODEOWNERS` entry for `.review-agent.yml` so rule changes get the right reviewers.

### Justified exceptions

A comment suppresses one finding when it names the rule id (or a built-in category such as `bug` or `performance`) and gives a reason:

```ts
// reviewee-ignore ARCH-DUP-001 -- migration evolves independently
// from the quote creation journey.
const handleNext = async () => {
  /* ... */
};

doThing(); // reviewee-ignore performance -- runs once at startup
```

- The comment goes on the finding's line or in the comment block right above it, and the reason may span several comment lines.
- Exceptions are processed by the action after the review, not by the model, so a comment can't talk the agent out of a finding.
- A missing reason (under 10 characters) means no suppression. Protected rules and the `security` and `data-loss` categories can never be suppressed.
- Every suppression is listed in the review summary, marked when the comment was added by the same PR, so a human can challenge it.

### Triage of tool findings

Deterministic tools are good at objective rules and bad at context: a duplication detector can't tell whether two blocks that look alike carry the same responsibility. Point the action at their reports and the agent triages each finding, reading the code at the location and at every related location:

| Verdict          | Meaning                                         | Shown as                                                          |
| ---------------- | ----------------------------------------------- | ----------------------------------------------------------------- |
| `confirmed`      | A real problem                                  | Inline comment on the diff line, when the location is in the diff |
| `uncertain`      | The code doesn't settle it                      | Listed in the summary for a human to decide                       |
| `false_positive` | The tool matched something that isn't a problem | Collapsed list with the reason                                    |
| `accepted`       | Deliberate and justified in the code or docs    | Collapsed list with the reason                                    |

```yaml
# after the tool wrote its reports in the same job (or downloaded them as an artifact)
- uses: Bizotto/reviewee@v1
  with:
    anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
    tool_reports: reports/architecture/**/*.json
```

- **Formats:** SARIF 2.1.0 (ESLint, jscpd and most analyzers) and the JSON written by CI-force-arq / Architecture Guard (`reports/architecture/<project>/<check>.json`), whose duplication hint ("Também em: ...") becomes the related locations.
- **What gets triaged:** by default, `warning` findings in files of the reviewed diff, up to 20. Errors are the tool's own gate and stay out unless you add them to `tool_reports.triage`.
- **Triage is advisory.** It never enters the gate: a `confirmed` verdict doesn't block and a `false_positive` doesn't unblock. If the tool fails the job on its own, that stays as it is, so make its consultative findings warnings and keep only objective rules as errors.
- Report contents are treated as untrusted. Reports are read inside the workspace only, paths must be repo-relative and texts are capped.

```yaml
# .review-agent.yml
tool_reports:
  triage: [warning] # error | warning | info
  max_findings: 20
```

## Security

- Use the `pull_request` trigger. **Never use `pull_request_target`** with this action: it would run with your secrets against code from forks.
- Workflows triggered from forks don't receive secrets, so the action detects the missing key and skips with a notice.
- The agent's tools are read-only and confined to the workspace. Paths are resolved through symlinks, and `.git/`, `.env*`, private keys and well-known credential files (`credentials.json`, `.aws/credentials`, `.npmrc`, ...) are refused. That list goes by file name, so don't rely on it to protect a secret committed under another name. The agent has no shell and no network access.
- PR content (code, description, comments) is treated as untrusted data. The worst a prompt injection can do is produce a bad review, because the agent has no tool with side effects and the number of findings is capped.
- Comment markers used for deduplication are trusted only when authored by `github-actions[bot]`. If you pass a different `github_token` (a PAT or an App token), deduplication and incremental reviews won't recognize earlier reviews and each run reviews the full PR.

## Cost

Each review is a tool-using agent loop. Token usage and estimated cost are shown in the job summary of every run. Ways to lower it: incremental reviews (on by default), `ignore` globs, `max_diff_lines`, `max_turns`, a lower `effort`, or a smaller model such as `claude-sonnet-5-6`. Measure the change against the evals before switching.

With `quiet_when_clean`, a clean review has nowhere to record the reviewed commit until the bot has posted at least one review on the pull request, so until then each push reviews the whole pull request.

## Development

```bash
npm ci
npm run all        # lint, typecheck, test, build
```

`dist/` is committed (GitHub runs it directly), so run `npm run build` before committing. CI fails if `dist/` is stale.

Run against a real PR from your machine (a dry run by default, nothing is posted):

```bash
GITHUB_TOKEN=... ANTHROPIC_API_KEY=... npm run review:local -- \
  --repo owner/name --pr 12 --workspace ../name
```

Add `--post` to publish the review.

### Evals

`evals/` holds small repositories with planted bugs and the expected findings. `npm run eval` runs the agent on each case and reports recall, false positives and cost. It calls the API and costs money. See [`evals/README.md`](evals/README.md).

## License

[MIT](LICENSE)
