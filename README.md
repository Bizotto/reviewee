# review-agent

A GitHub Action that reviews pull requests with Claude. It reads the diff, explores the repository with read-only tools to understand the context, and posts a review with inline comments on the lines that have real bugs.

- **Bugs, not style.** Each finding must describe a concrete failure scenario. Formatting, naming and "consider adding tests" are out of scope.
- **Only the current diff.** It comments only on lines the PR changed and doesn't flag pre-existing issues.
- **Never blocks merge by default.** Findings are posted as a `COMMENT` review plus warning annotations, and the check stays green unless you opt in to `gate.mode: fail`.
- **Incremental.** New pushes are reviewed as a delta since the last reviewed commit, and comments already posted are not repeated.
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

| Input               | Default             | Description                                   |
| ------------------- | ------------------- | --------------------------------------------- |
| `anthropic_api_key` | (required)          | Anthropic API key                             |
| `github_token`      | `github.token`      | Token used to read the PR and post the review |
| `model`             | from config         | Overrides `model`                             |
| `effort`            | from config         | Overrides `effort`                            |
| `max_findings`      | from config         | Overrides `max_findings`                      |
| `config_path`       | `.review-agent.yml` | Config file location                          |

Outputs: `findings_count`, `review_url`.

### Configuration

Optional. Put a `.review-agent.yml` in the repository; see [`.review-agent.example.yml`](.review-agent.example.yml) for every key and its default. The file is read from the PR's **base** commit, as is an optional `REVIEW.md` with free-form review guidance, so a pull request can't change its own review rules.

Skip a single PR by adding the `skip-review` label.

## Security

- Use the `pull_request` trigger. **Never use `pull_request_target`** with this action: it would run with your secrets against code from forks.
- Workflows triggered from forks don't receive secrets, so the action detects the missing key and skips with a notice.
- The agent's tools are read-only and confined to the workspace. Paths are resolved through symlinks, and `.git/`, `.env*`, keys and credential files are refused. The agent has no shell and no network access.
- PR content (code, description, comments) is treated as untrusted data. The worst a prompt injection can do is produce a bad review, because the agent has no tool with side effects and the number of findings is capped.
- Comment markers used for deduplication are trusted only when authored by `github-actions[bot]`. If you pass a different `github_token` (a PAT or an App token), deduplication and incremental reviews won't recognize earlier reviews and each run reviews the full PR.

## Cost

Each review is a tool-using agent loop. Token usage and estimated cost are shown in the job summary of every run. Ways to lower it: incremental reviews (on by default), `ignore` globs, `max_diff_lines`, `max_turns`, a lower `effort`, or a smaller model such as `claude-sonnet-5-5`. Measure the change against the evals before switching.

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
