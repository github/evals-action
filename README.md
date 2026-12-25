# Evals Action

One GitHub Action to validate, lint, run your Vally evals, and update **one
sticky PR comment** with the suite, eval names, verdicts, and evidence links.
Vally owns selection, execution and grading; the Action handles installation
and GitHub integration.

Use `github/evals-action@v0` for the latest 0.x pilot release (see
[releases](https://github.com/github/evals-action/releases)).
Use an exact tag such as `@v0.2.0` to stay on a specific Action release. The `v0` tag advances as
new 0.x releases are published; the interface may change during the pilot.
Supported host: **Linux x64 GitHub-hosted runners**; the Action uses Node 24
without a Node setup step. Your repository's Actions policy must allow it.

## Background

Planned work and known gaps are tracked in this repository's
[issues](https://github.com/github/evals-action/issues). Contributions are
welcome; see [CONTRIBUTING.md](CONTRIBUTING.md).

## Requirements

- A Linux x64 GitHub-hosted runner, such as `ubuntu-latest`. The Action runs
  on Node 24, so no Node setup step is needed.
- A Vally project in your repository: a `.vally.yaml` file and the evals it
  selects. See the [Vally documentation](https://microsoft.github.io/vally/).
- An Actions policy that allows `github/evals-action`.
- For `all` and `run` with Copilot workflow-token authentication: an
  organization repository needs the **Allow use of Copilot CLI billed to the
  organization** policy, or a personal repository needs the owner's Copilot
  seat. `lint` and `report` don't call models.

The Action installs the Vally CLI from npm at run time. It doesn't install your
project's own dependencies, so add setup steps for any plugins or tools your
evals need.

## Quick start

One job, one checkout, one Action step. `command` defaults to `all`:
validate configuration, lint the project, run the selected evals if lint
succeeds, and post the result on PRs. Manual runs produce summaries and
artifacts without attempting to comment. Save this in your repository as
`.github/workflows/evals-ci.yml`:

```yaml
name: Evals
on:
  pull_request:
    paths:
      - evals/**
      - .github/workflows/evals-ci.yml
  workflow_dispatch:

permissions:
  contents: read

jobs:
  evals:
    if: github.event_name == 'workflow_dispatch' || github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions:
      contents: read
      copilot-requests: write
      pull-requests: write
    concurrency:
      group: evals-${{ github.workflow_ref }}
      cancel-in-progress: false
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: github/evals-action@v0
        with:
          working-directory: evals
          suite: smoke
```

Replace `evals` with your Vally project directory and `smoke` with your suite.
Adjust the trigger paths to include your evals, configuration, skills and other
inputs. No command or token inputs are needed: the Action uses the job's
automatic `${{ github.token }}`. Keep the concurrency block as shown so
overlapping runs cannot create duplicate reports.

Lint checks the entire project; the suite selects which evals run. Failed lint
skips evaluation. A failed eval still updates the comment, and the job remains
failed. The comment shows the suite, eval names, trial results and evidence links.

Vally defaults to the registry's **latest stable release**. To select an exact
version instead, add `vally-version`, for example:

```yaml
with:
  working-directory: evals
  suite: smoke
  vally-version: '0.22.0' # Optional; omit for latest stable
```

The Action version (`@v0` or an exact tag such as `@v0.2.0`) and Vally version are independent. Selecting a
published Vally release does not require an Action update. New versions work
while the native CLI and evidence contracts remain compatible.
Unsupported behavior or malformed evidence fails explicitly;
there is no silent downgrade. Stable exact versions and `latest` are supported,
not version ranges or prereleases.

**Default `all` mode can incur Copilot usage charges.** Organization repositories
need the **Allow use of Copilot CLI billed to the organization** policy.
Organization workflow-token usage is billed to the organization; personal
repository usage is billed to the owner's Copilot seat. Native overrides remain
optional. `all` defaults to zero retries; explicit `run` retains Vally's default
unless `max-retries` is provided. Trials are not API calls or a currency budget.

**Simple mode deliberately combines permissions.** The evaluator's automatic
token can also write PR comments. Trusted eval setup, plugins and model tools
may access that token. This is convenient, not credential isolation. Use only
trusted reviewed sources, grant no unnecessary permissions, and use separate
commands/jobs below when you need a narrower model token.

## Running after another workflow

This lint-only example evaluates the test merge of a same-repository PR after
its `CI` workflow succeeds. Install the receiving workflow on the default
branch. Replace `CI` and `.github/workflows/ci.yml` with the source workflow's
name and exact path. Configure `reviewed-evals` as a protected environment
with required reviewers; simply naming an environment does not require approval.

```yaml
name: Evals after CI
on:
  workflow_run:
    workflows: [CI]
    types: [completed]

permissions:
  contents: read
  actions: read
  pull-requests: read

jobs:
  lint:
    if: >-
      github.event.workflow_run.conclusion == 'success' &&
      github.event.workflow_run.event == 'pull_request' &&
      github.event.workflow_run.pull_requests[0].number &&
      github.event.workflow_run.head_repository.full_name == github.repository
    runs-on: ubuntu-latest
    environment: reviewed-evals
    steps:
      - uses: actions/checkout@v7
        with:
          ref: refs/pull/${{ github.event.workflow_run.pull_requests[0].number }}/merge
          persist-credentials: false
      - uses: github/evals-action@v0
        with:
          command: lint
          source-workflow: .github/workflows/ci.yml
          working-directory: evals
```

Before execution, the Action checks the triggering run and its latest successful
attempt against GitHub, verifies the open PR's head and target branch, and requires
the checkout to be GitHub's current signed test merge of the PR head and
independently fetched target branch tip, with that tip equal to or descended from the trigger's PR base
snapshot. GitHub's pending mergeability calculation is retried briefly;
missing or ambiguous PR associations and stale merges fail closed. For a successful default-branch
push from the configured workflow, check out `github.event.workflow_run.head_sha`
instead. That source workflow must declare a nonempty `push.branches` or
`push.branches-ignore` filter and no `push.tags` or `push.tags-ignore` filter.
Both execution and reporting read this configuration at the source head with
`contents: read`; unfiltered or tag-capable triggers cannot prove that a short
ref name identifies a branch rather than a same-named tag.
Use the same `source-workflow` for a separate `report` job; it verifies
the recorded source attempt, even after a source workflow rerun, and that a
recorded PR revision is GitHub's signed test merge of
the verified head into a base at or after the trigger's PR base snapshot,
using the triggering event's PR association, without requiring the live run
association, PR or target branch to remain unchanged. It needs no candidate
checkout or PR-write permission.
Results appear in the job summary and artifacts, not a PR comment.

Review the candidate before approving the job. Lint can load project code;
approval does not sandbox it. For paid evaluation, explicitly grant only the
model permissions needed by the execution job and keep the reporter separate.

## Advanced: separate jobs and permissions

The **same Action** can be used in separate jobs. There is no custom verdict
job: a failed lint or run job already makes the workflow fail, while
`if: always()` allows reporting after that failure.

| Job | Action command | Job permissions |
| --- | --- | --- |
| Lint | `lint` | `contents: read` |
| Evaluate | `run` | `contents: read`, `copilot-requests: write` |
| Comment | `report` | `actions: read`, `contents: read`, `pull-requests: write` |

This complete alternative keeps PR-write permission out of the evaluator job.
Each execution job needs a checkout because jobs have separate filesystems;
the reporting job does not. All tokens below are GitHub-generated job tokens,
not PATs or stored secrets. Artifacts are uploaded automatically by `lint` and
`run`. The `report` step discovers them by the shared `report-id` (default
`evals`), so no step IDs, job outputs, artifact inputs, or fallback report steps
are needed.

<details>
<summary>Show the three-job workflow</summary>

```yaml
name: Evals
on:
  pull_request:
    paths:
      - evals/**
      - .github/workflows/evals-ci.yml
  workflow_dispatch:

permissions:
  contents: read

jobs:
  lint:
    if: github.event_name == 'workflow_dispatch' || github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: github/evals-action@v0
        with:
          command: lint
          working-directory: evals

  run:
    needs: lint
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions:
      contents: read
      copilot-requests: write
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: github/evals-action@v0
        with:
          command: run
          working-directory: evals
          suite: smoke
          copilot-token: ${{ github.token }}
          max-retries: 0

  report:
    needs: [lint, run]
    if: always() && (github.event_name == 'workflow_dispatch' || github.event.pull_request.head.repo.full_name == github.repository)
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      actions: read
      contents: read
      pull-requests: write
    concurrency:
      group: evals-${{ github.workflow_ref }}
      cancel-in-progress: false
    steps:
      - uses: github/evals-action@v0
        with:
          command: report
```

</details>

The report step prefers run evidence and includes lint evidence when available.
If the run produced no artifact, it reports lint only with a warning, never an
evaluation pass. No matching artifacts is an explicit reporting failure.
Discovery is restricted to this workflow run and attempt; rerunning just the
report job does not reuse earlier-attempt artifacts. Rerun the producing jobs
as well. Missing digests, expired artifacts, and multiple matches for the same
command fail rather than selecting an arbitrary result.

Do not give the run job PR-write permission if you want isolation. Explicit
`run` does not use the automatic `github-token` for model execution; pass `copilot-token` or
name advanced credentials explicitly. `report` uses its own automatic job
token, or an explicit `report-token` override.

The explicit `run` step sets `max-retries: 0` to match simple mode; otherwise
explicit run retains Vally's retry default. If eval execution cannot produce an
artifact, only the available lint evidence is reported; the failed run job is
still visible in GitHub checks.

### Custom identities and explicit overrides

For independent suites, set the same identity on each suite's lint, run and
report steps, for example `report-id: smoke` or `report-id: regression`. Keep
one serialized report step per identity. Automatic discovery also recognizes
the legacy `evals-run` / `evals-lint` identities on artifacts produced by this
version, but using one shared identity is simpler.

Explicit IDs and digests remain available. For example, the old wiring is
still supported when you need to select exact artifacts:

```yaml
with:
  command: report
  report-id: evals-run
  source-artifact-id: ${{ needs.run.outputs.artifact-id }}
  source-artifact-digest: ${{ needs.run.outputs.artifact-digest }}
  lint-artifact-id: ${{ needs.lint.outputs.artifact-id }}
  lint-artifact-digest: ${{ needs.lint.outputs.artifact-digest }}
```

Providing the primary ID/digest pair bypasses discovery entirely; it reports
only that artifact and any explicitly supplied lint companion, preserving
existing workflows without requiring `actions: read`. Alternatively, supply
only the lint ID/digest pair to override lint while discovering run evidence.
Overrides still undergo digest and repository/run/attempt checks. Each known
checkout revision must match `GITHUB_SHA` on ordinary events or pass
`workflow_run` source verification. Combined reports must also agree on checkout
revision.
Artifacts uploaded by older Action versions require explicit IDs/digests.
An unknown checkout revision can preserve a pre-execution error, but cannot
carry native groups, engine/run identity, or nonzero execution/verdict counts.
Partial native results still require a known, verified checkout revision.
An imported `not-run` outcome, including an empty selection, also requires a
verified checkout revision.

### Baseline vs. Candidate PR comparison

To include a top-level **Ship / No-ship / Re-run verdict summary table** (`✅ Ship`,
`🛑 No ship`, `⚠️ Re-run`) and a collapsible **Telemetry, token deltas & run
evidence** `<details>` section (`Baseline vs. Candidate comparison`, `Quality &
token summary`, and evidence links) in the sticky PR comment, run the baseline
arm with a distinct `report-id` (such as `evals-baseline`), run the candidate
arm with `report-id: evals`, and pass `baseline-report-id: evals-baseline` to
the `report` step:

```yaml
  report:
    needs: [lint, run-baseline, run]
    if: always() && github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      actions: read
      contents: read
      pull-requests: write
    concurrency:
      group: evals-${{ github.workflow_ref }}
      cancel-in-progress: false
    steps:
      - uses: github/evals-action@v0
        with:
          command: report
          report-id: evals
          baseline-report-id: evals-baseline
```

`run-baseline` runs in the same workflow run, attempt, and PR checkout revision
(restoring only the baseline skill or target files before invoking `command: run`
with `report-id: evals-baseline`), and aggregate turns, duration, and token deltas
are shown when both arms share the same selection and per-eval trial counts.
You can also pass `baseline-artifact-id` and `baseline-artifact-digest`
explicitly instead of discovering the baseline artifact by `baseline-report-id`
(matching `baseline-report-id`, or `<report-id>-baseline` when omitted).
If a baseline fails before its checkout revision is known, its authenticated
error and artifact link are preserved separately in the job summary. The
candidate is reported without a comparison; malformed or mismatched baseline
artifacts still fail verification.

## Commands

| `command` | Behavior |
| --- | --- |
| Omitted / `all` | Validate inputs, lint, run after successful lint, publish evidence, and update the PR comment. |
| `lint` | Native whole-project lint. No selector or model credentials needed. Publishes a summary and artifact, without commenting. |
| `run` | Native `vally eval --require-pass --output=jsonl ...`. Requires a suite, eval paths or tags. Publishes a summary and artifact, without commenting. With `experiments`, runs `vally experiment run --require-pass` instead. |
| `merge` | Downloads this run's `experiment-shard` artifacts for the same `report-id`, runs `vally experiment merge --require-pass`, and publishes a run artifact for `report`. Needs `actions: read`. |
| `report` | Verify structured artifacts and write the report to the job summary. Only `pull_request` updates the sticky comment. Never installs Vally or runs a model. |
| `plan` | Reserved and unsupported; fails explicitly, never runs an eval. |

Native arguments are separate argv values, never interpolated shell commands.
The Action does not parse `.vally.yaml`, implement grading, expand shell globs,
or install custom project dependencies. A suite cannot combine with paths/tags;
paths and tags can combine using Vally's native syntax. Put native glob patterns
in a suite rather than `eval-paths`. Lint ignores selectors with a warning;
explicit lint rejects execution overrides.

### Experiments

`experiments` lists literal `*.experiment.yaml` or `*.experiment.yml` paths.
Each one runs with `vally experiment run --require-pass`. Vally exits 0 when a
grade fails unless `--require-pass` is set, so the Action never trusts the exit
code alone. It reads Vally's run manifest and each variant's `results.jsonl` and
`run-summary.jsonl`, then applies Vally's own outcome summarizer. The report
shows one row per experiment, variant and eval.

Experiments cannot be combined with a suite, eval paths or tags. To run both,
use separate steps with separate report IDs, such as `evals` and `experiments`.
Only the `workers` override applies to experiments.

A variant can point at a skill version under
`.copilot/evals/skill-versions/<skill path>/<encoded ref>/` at the project root.
Like other experiment paths, write it relative to the experiment file (for
example `../.copilot/...` from `evals/`). Before every run,
the Action refreshes each referenced folder from local Git. It never fetches, so
check out with `fetch-depth: 0`. Use the exact ref the experiment names, for
example `origin/main` in CI.

To shard one experiment, set `command: run` and `experiment-shard: i/n` in a
matrix. Each shard uploads only its plan, its manifest and the per-variant
results, bundled as one `shard.json` file in an `evals-experiment-shard`
artifact. Shard results keep grades and
metrics but drop model and tool output, events, generated grader names and labels,
grader evidence and workspace paths. The staged plan keeps grader types and
Vally's plan digest. Grader settings, resolved defaults and environment values
stay out of the shard artifact. A shard produces no report or verdict.

Pin the same Action commit and the same exact `vally-version` in every shard
and the merge job. Each job resolves `latest` independently. **Rerun every
shard when either version changes** because Vally can reject mixed plan snapshots.
Replace both `@v0` references below with the same commit SHA before running.

With both versions unchanged, a `command: merge` job with the same `report-id` and experiment
picks, for each index, the latest attempt up to the current one. It requires
every index from 1 to n, then merges and checks the verdict, and uploads the run
artifact that `command: report` comments on. Shard run IDs are stable across
reruns of failed jobs, and include the checkout commit and each skill version's
commit, so shards built from different code never merge.

```yaml
jobs:
  shard:
    strategy: { matrix: { shard: [1/2, 2/2] } }
    steps:
      - uses: actions/checkout@v7
        with: { fetch-depth: 0 }
      - uses: github/evals-action@v0
        with:
          command: run
          working-directory: .
          experiments: evals/model.experiment.yaml
          vally-version: '0.22.0'
          experiment-shard: ${{ matrix.shard }}
          report-id: experiments
  merge:
    needs: shard
    permissions: { actions: read, contents: read }
    steps:
      - uses: actions/checkout@v7
      - uses: github/evals-action@v0
        with:
          command: merge
          working-directory: .
          experiments: evals/model.experiment.yaml
          vally-version: '0.22.0'
          report-id: experiments
```

## Inputs

| Input | Meaning |
| --- | --- |
| `command` | Optional; defaults to `all`. Also `lint`, `run`, `merge`, `report`; `plan` is unsupported. |
| `working-directory` | Required for all/lint/run/merge; project path relative to checkout, resolving inside it. Omit for report. |
| `suite` | Native suite for all/run; mutually exclusive with paths/tags. |
| `eval-paths` | Newline-separated literal paths for all/run. Spaces are preserved. No shell expansion. |
| `tags` | Newline-separated native filters for all/run, e.g. `cost=free` or `flaky!=yes`. |
| `experiments` | Newline-separated literal `*.experiment.yaml` / `*.experiment.yml` paths for all/run/merge. Exclusive with suite, paths and tags. See [Experiments](#experiments). |
| `experiment-shard` | Optional `i/n` (n ≤ 999) for `run` with exactly one experiment. Sets outputs `shard-artifact-id` and `shard-artifact-digest`. |
| `github-token` | Defaults to `${{ github.token }}`. Used for model auth and PR reporting in all; artifact discovery and PR commenting in report; not forwarded in explicit lint/run. Discovery requires `actions: read`. |
| `source-workflow` | Required only for `workflow_run`, including `report`: the literal source workflow path, e.g. `.github/workflows/ci.yml`. Provenance checks use `github-token` and require `actions: read` and `contents: read`; PR execution also needs `pull-requests: read`. PR reporting validates the recorded GitHub test merge and base lineage; push sources require branch-only triggers at the source head. |
| `copilot-token` | Optional explicit model token. Overrides automatic model auth in all; supports workflow-token auth in explicit run. |
| `credential-env` | Advanced evaluator credential variable names, one per line, for BYOK/custom providers. Supplying these disables automatic model-token injection in all. Never put values here. Cannot list `COPILOT_GITHUB_TOKEN` with `copilot-token`. |
| `report-token` | Optional bot/App comment token override for all/report. Discovery uses `github-token`, falling back to this token if absent. Human/PAT reporters are refused. Not valid on explicit lint/run. |
| `report-id` | Shared lint/run/report identity, default `evals`; letters/digits/underscore/hyphen. Maximum 64 characters (59-character prefix for all). Advanced `evals-run` / `evals-lint` share the `evals` comment. |
| `vally-version` | Default `latest`, resolved once per job to the npm latest stable release. Set an exact published stable version to pin the CLI. No per-version Action update is required. |
| `model` | Native model override, including comma-separated native model lists. |
| `runs`, `workers`, `timeout` | Positive integer native run overrides. Timeout is per trial in seconds. |
| `max-retries` | Nonnegative run override. All mode defaults to 0; explicit run preserves native default. |
| `source-artifact-id`, `source-artifact-digest` | Optional paired overrides for report: exact primary artifact ID and its 64-character lowercase SHA-256 digest. Omit for automatic discovery. Providing both bypasses all discovery. |
| `lint-artifact-id`, `lint-artifact-digest` | Optional paired lint override for report. Uses the shared report ID or legacy primary ID prefix plus `-lint`. Without a primary override, run evidence is still discovered. |
| `baseline-report-id` | Optional baseline report identity for report mode (e.g. `evals-baseline`). Discovers the matching current-run/attempt run artifact unless `baseline-artifact-id` is set. |
| `baseline-artifact-id`, `baseline-artifact-digest` | Optional paired baseline run override for report mode. Must be distinct from primary and lint artifacts. |
| `upload-transcripts` | Default false; opt in to raw native JSONL and stdout/stderr, potentially sensitive. |
| `artifact-retention-days` | 1-90, default 7; subject to repository retention policy. |

## Outcomes and evidence

Native terminal JSONL, run identity, trial/group counts, and native verdicts
determine the result. Failed grades fail the Action even with process exit zero.
Operational errors, malformed evidence, invalid configuration, and nonzero
exit with a passing summary also fail. Posting a successful comment does not
clear an existing native failure. Comment or required-artifact publication
failure also fails the Action without rewriting its native outcome output.

Lint success is `validated`, not an eval pass. A fully evidenced empty run with
exit zero warns and reports `not-run`: nonblocking but **not a pass**. Ambiguous
empty discovery with nonzero exit or missing JSONL remains an error. Ungraded
trials and native verdict rules retain Vally's native semantics.
A passing check doesn't guarantee the AI will get it right every time.

| Output | Meaning |
| --- | --- |
| `outcome` | `validated`, `passed`, `failed`, `error`, `cancelled`, or `not-run`. In all, reflects the run or lint failure. |
| `plan-completeness` | Completeness of terminal evidence, not a plan preview. Lint is unknown. |
| `executed` | Non-skipped trial count, including repetitions; absent when unknown. |
| `passed`, `failed` | Counts of executed eval/variant/model groups; absent when unknown. |
| `vally-version` | Acquired native CLI version. |
| `result-path`, `artifact-id`, `artifact-digest` | Primary structured report path and artifact identity. |
| `lint-artifact-id`, `lint-artifact-digest` | Companion lint evidence produced by all after successful lint. |
| `native-diagnostics-path` | Local raw logs/output directory under runner temporary storage. |

Structured artifacts contain status, revision, suite, bounded native eval and
model names, engine/dependency identities, counts, verdicts, optional
score/turn/duration/token summaries, and hashed group identities.
For failed evals, job summaries and PR comments show **Failed graders** by
eval, model and case, even with `upload-transcripts: false`. Each check lists
its configured name (otherwise its type and position) and one-based trial
numbers. Only explicit failures on failed trials appear. Advisory misses,
low scores alone and missing grader details do not identify a failed check.
Vally still decides the verdict and applies thresholds.

The structured report keeps up to 50 case/grader rows and 20 trial numbers per
row. Markdown may show fewer rows to fit the comment. Omitted counts appear
alongside the results. Use the same Action version for `run` and `report`:
older readers reject the extra fields.

Reports exclude full source paths, prompts, generated labels, grader evidence,
model and tool output, and raw exception text. They do not infer failure reasons from grader text.
Names are Markdown-escaped in comments; do not store secrets in suite, eval,
case, grader or model names. Comments show at most 100 groups (and up to 25 groups in quality
and comparison tables) and link to the complete artifact.
Raw JSONL above 64 MiB is refused rather than partially interpreted.

Optional transcripts may contain prompts, secrets and proprietary code.
Perfect redaction is not guaranteed. Cancellation forwards signals to the
owned process group; hard job cancellation may prevent artifacts/comments.

## Trust and authentication

Use trusted reviewed evals and select your own triggers/approval policy.
Fork `pull_request` events and `pull_request_target` are excluded before acquisition. Native lint
can load executable plugins; run can invoke setup scripts, graders, providers
and model tools. Environment filtering is not an OS sandbox. The Action
records the checkout HEAD and checks that it remains unchanged before execution,
but this does not prove that workflow preparation left every working file unchanged.

For `push`, `pull_request` and `workflow_dispatch`, checkout HEAD must match
`GITHUB_SHA`. The only other supported trigger is the verified default-branch
`workflow_run` described above. Its reports distinguish the trusted workflow
revision from the evaluated commit and identify the source workflow, run,
attempt, head and (for PR sources) PR number. An artifact cannot select a SHA;
a recorded PR revision must be GitHub's signed test merge of the verified head.
For `pull_request` events, PR comment publication additionally requires the
reported checkout revision to match the current PR head or merge revision.
Configure protected environment approvals and minimum job permissions, including
`copilot-requests: write` for workflow-token model use and `actions: read` for
artifact discovery. Executing untrusted code can expose credentials and network
access even after approval; use isolated jobs and trusted inputs.

All mode deliberately shares the job token between Copilot and PR reporting.
The Action cannot remove a token's permissions. Separate jobs are an optional
hardening pattern, not a GitHub requirement. Even though credentials are
omitted from lint/version/install subprocess environments, code executing
under the same runner user is not isolated from the rest of the job.

Token inputs are masked and removed from their `INPUT_*` environment variables.
Only native run gets `COPILOT_GITHUB_TOKEN`; `GITHUB_TOKEN`, `GH_TOKEN`, artifact
service tokens and process-injection variables are not forwarded. An explicit
`copilot-token` or `credential-env` replaces automatic model authentication in
all; no stored personal credential fallback is used.

Vally collects pseudonymous usage telemetry by default; the Action does not
force telemetry on or off. See [Vally's telemetry reference](https://microsoft.github.io/vally/reference/telemetry/)
for what it collects and how to opt out.

To opt out, set `VALLY_TELEMETRY_OPTOUT: '1'` (or `DO_NOT_TRACK: '1'`) in your
workflow's `env`:

```yaml
- uses: github/evals-action@v0
  env:
    VALLY_TELEMETRY_OPTOUT: '1'
  with:
    working-directory: evals
    suite: smoke
```

Caller-provided `VALLY_TELEMETRY_OPTOUT`, `DO_NOT_TRACK`, and `OTEL_SDK_DISABLED`
environment values are preserved unchanged during evals, lint and version
checks, including explicit opt-outs, without listing them in `credential-env`.
Other environment filtering remains unchanged;
telemetry endpoints, headers and arbitrary ambient variables are not forwarded.

When telemetry is not opted out (`VALLY_TELEMETRY_OPTOUT` is not `1`, `true`,
or `yes`; `DO_NOT_TRACK` is not `1` or `true`; and `OTEL_SDK_DISABLED` is not
`true`), the Action passes discrete caller-attribution variables to Vally:
`VALLY_TELEMETRY_CALLER=evals-action`, `VALLY_TELEMETRY_CALLER_HOST=github-actions`,
`VALLY_TELEMETRY_CALLER_SURFACE=cli`, a per-invocation lowercase UUID v4
`VALLY_TELEMETRY_CORRELATION_ID` (preserving a valid caller-supplied UUID v4
when set), and `VALLY_TELEMETRY_CALLER_VERSION` when `GITHUB_ACTION_REF` is a
strict release or prerelease semver tag (omitted for moving tags such as `v0`,
commit SHAs, or local checkouts). These variables contain no repository names,
actor logins, file paths, or secrets, and are omitted whenever telemetry is
opted out.

See [Copilot in Actions](https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli-in-actions)
and [SDK server authentication](https://docs.github.com/en/copilot/how-tos/copilot-sdk/auth/server-to-server-tokens).
Live entitlement, organization policy, subject/judge compatibility and billing
must be qualified for the consumer account; model-free controls do not prove them.

## One sticky PR report

All and report share one bot-owned comment per repository, caller workflow
path and normalized report ID, independent of command, selection or job name.
Reruns and suite changes update it. Older runs/attempts cannot overwrite newer
reports; the PR revision is refreshed before writes. Human comments are never
edited, and ambiguous writes are not retried.

The reporting job (or workflow) must use the exact non-cancelling concurrency
group shown above. Workflow source at the immutable run revision is validated;
matrix/reusable-job report topology and ambiguous report identities are refused.
Keep concurrency on the report job for separate commands: lint and run do not
need it. It serializes comment writers so overlapping runs cannot both create
a comment or overwrite a newer result. `cancel-in-progress: false` lets an
active reporter finish. Omitting this block fails PR reporting explicitly.
Legacy paired `-run` / `-lint` report steps remain supported but must be
mutually exclusive. Separate reporting jobs must use the same concurrency group.

Report mode discovers artifacts using the authenticated current-run listing
and its SHA-256 digests, or uses explicit ID/digest pairs. It downloads the
selected artifacts itself, verifies digests and current
repository/run/attempt identity, and accepts only a bounded
`report.json`. Each known artifact revision must match `GITHUB_SHA` on ordinary
events or pass `workflow_run` source verification. Unknown-revision
pre-execution errors without native evidence can be summarized separately.
A companion must be successful lint from the same run/revision,
but it can originate in a separate lint job. On events other than `pull_request`,
report mode writes the verified report to the job summary without calling
comment APIs. PR-sourced execution verifies the live PR and target tip; report
mode verifies the source run, GitHub's signed test merge of the verified head,
and that its base descends from the trigger's PR base snapshot, without
depending on current PR state.

## Example skill and eval

[`examples/copilot-smoke`](examples/copilot-smoke) contains a real skill and an
eval that checks both skill invocation and exact output. This repository's
[`Copilot E2E` workflow](.github/workflows/copilot-e2e.yml) tests it with one
checkout and one `uses: ./` step, using the Action's defaults. In your repository,
use `github/evals-action@v0` instead.

The Action prerelease is not listed on Marketplace. Organizations
that require full-SHA Action references can pin the commit of a
[release tag](https://github.com/github/evals-action/releases), for example
`uses: github/evals-action@<40-character-sha> # v0.2.0`.

## Development and acquisition

Acquisition resolves `latest` or the exact requested version from npm and
records the concrete version and SHA-512 package integrity once per job.
It generates a dependency lock in a private runner temporary directory,
validates registry origins and integrity metadata, and uses
`npm ci --ignore-scripts` to install that graph. It verifies the package,
executable, installed tree and unchanged lock before execution or cache reuse.
It never clones a product branch or installs from customer manifests.

No Vally-version-specific lockfile is committed to the Action. Dependency
resolution is fresh in each job and fixed within that job; `latest` can change
between jobs. An exact CLI pin fixes the top-level package but its transitive
dependencies can still change between jobs according to upstream ranges.
Both modes trust npm and the upstream dependency graph; recorded digests are
provenance, not a claim that the graph was reviewed with the Action.

The development dependency remains pinned to Vally 0.22.0 for deterministic,
model-free CLI contract tests. It is a test fixture, not a runtime allowlist.

Bundled dependencies are listed in
[`dist/bundled-dependencies.json`](dist/bundled-dependencies.json), with available
full terms in [`dist/THIRD-PARTY-NOTICES.txt`](dist/THIRD-PARTY-NOTICES.txt) and
retained inline notices in [`dist/index.cjs.LEGAL.txt`](dist/index.cjs.LEGAL.txt).

Use Node 24 and the pinned pnpm version. Run `pnpm check`, rebuild and commit
`dist/index.cjs`, and follow [CONTRIBUTING.md](CONTRIBUTING.md). Security reports
belong through [SECURITY.md](SECURITY.md), not public PR comments.

## License

This project is licensed under the terms of the MIT open source license. Please refer to the [LICENSE](./LICENSE) file for the full terms.

## Maintainers

The maintainers are listed in [CODEOWNERS](.github/CODEOWNERS).

## Support

This Action is under active development. See [SUPPORT.md](SUPPORT.md) for how
to file issues and get help.

## Acknowledgement

The Action runs evals with [Vally](https://microsoft.github.io/vally/). Thanks
to the Vally maintainers and to the open source projects listed in
[`dist/bundled-dependencies.json`](dist/bundled-dependencies.json).
