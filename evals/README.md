# Evals

Measures recall, precision and cost of the review agent on small PRs with planted bugs.

**Warning:** this calls the Anthropic API for real and costs money (a few cents to a dollar per case, depending on model and effort). It needs `ANTHROPIC_API_KEY` in the environment.

## Case layout

```
evals/cases/<case-name>/
  case.json    # { title, description, language: "en" | "pt-BR", config?: { rules, ... }, expected: [{ path, line, tolerance, note, rule_id? }] }
  diff.patch   # unified git diff of the PR
  repo/        # the files AFTER the change; this is the workspace the tools read
```

`expected[].line` is a new-side line number that is an added line in `diff.patch`. A finding matches an expected item when the path is equal and `|line - expected.line| <= tolerance`; each expected item matches at most once. Findings that match nothing are false positives. A case with `expected: []` measures false positives only. `config` holds extra `.review-agent.yml` keys for the case (usually `rules`); when an expected item has `rule_id`, the finding must report that rule. Findings are scored after the same post-processing a PR gets (rule levels, unknown rules dropped, `min_severity`).

A case may also have `reports/*.json` (SARIF or CI-force-arq JSON) and `expected_triage: [{ id, verdict: [...accepted verdicts], note }]`. The runner triages those findings and reports `triage_accuracy` separately from recall and precision.

`npm test` checks every case offline: the config parses, the diff files exist in `repo/`, every expected line is a commentable line of the patch, and every `expected_triage` id is a finding selected for triage.

## Running

```
export ANTHROPIC_API_KEY=...
npm run eval                          # all cases
npm run eval -- --case sql-injection  # one case
npm run eval -- --model claude-sonnet-5-5 --effort medium
```

`npm run eval` should run `node --experimental-strip-types --import ./evals/register.mjs evals/run.ts` (the register hook maps the sources' `.js` import specifiers to `.ts`). Results are printed as a table and written to `evals/results/<timestamp>.json`. The process exits non-zero if the API key is missing.

## Adding a case

Create the "before" repo in git, make the change, `git diff > diff.patch`, copy the final files into `repo/`, and list the planted bug lines in `case.json`.
