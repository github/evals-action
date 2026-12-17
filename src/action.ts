import * as core from '@actions/core';
import { DefaultArtifactClient } from '@actions/artifact';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseInputs, type Inputs } from './inputs.js';
import { checkoutRevision, containedFile, eventEligibility, inertEnvironment, object, projectDirectory } from './policy.js';
import { NativeError, nativeArguments, nativeEnvironment, runNative } from './native.js';
import { parseStructuredReport, renderReport, renderRunDiagnostics, structuredReport, type Report } from './reporting.js';
import { githubClient, ReportingError, takeReportToken, takeSecretInput } from './github.js';
import { assertReportEvidence, postReport } from './reporter.js';
import { acquireEngine, resolveRelease, sha256 } from './tooling.js';
import { discoverReportArtifacts, discoverShardArtifacts, extractSingleFileFromZip, reportArtifactName, shardArtifactName, type ReportArtifact } from './artifacts.js';
import { experimentRunId, mergeExperiment, packShard, runExperiments, SHARD_BUNDLE, stageShard, unpackShard } from './experiment.js';
import { prepareSkillVersions, resolveSkillVersions } from './skill-versions.js';
import { verifyRecordedRevision, verifyWorkflowRun, type WorkflowRunSource } from './workflow-run.js';

const execute = promisify(execFile);
type Evidence = { report: Report; artifactId: number };

export async function runAction(): Promise<void> {
  const githubToken = takeSecretInput('GITHUB-TOKEN', () => core.getInput('github-token'), process.env, core.setSecret);
  const reportToken = takeReportToken(() => core.getInput('report-token'), process.env, core.setSecret);
  const copilotToken = takeSecretInput('COPILOT-TOKEN', () => core.getInput('copilot-token'), process.env, core.setSecret);
  const requestedCommand = core.getInput('command').trim() || 'all';
  const reportMode = requestedCommand === 'report';
  const allMode = requestedCommand === 'all';
  const id = core.getInput('report-id').trim() || 'evals';
  const report: Report = {
    schemaVersion: 2, reportId: /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id) ? id : 'invalid',
    repository: process.env.GITHUB_REPOSITORY ?? 'unknown/unknown',
    workflowRunId: Number(process.env.GITHUB_RUN_ID ?? 0), workflowRunAttempt: Number(process.env.GITHUB_RUN_ATTEMPT ?? 0),
    sourceJob: process.env.GITHUB_JOB ?? 'unknown', selection: '0'.repeat(64),
    command: allMode ? 'lint' : requestedCommand === 'merge' ? 'run' : requestedCommand, outcome: 'error', completeness: 'unknown',
    revision: 'unknown',
    category: 'configuration', code: 'invalid-input-or-context',
  };
  let inputs: Inputs | undefined;
  let pullNumber: number | undefined;
  let companion: Evidence | undefined;
  let baseline: Evidence | undefined;
  const nativeFiles: string[] = [];
  let nativeDirectory: string | undefined;
  let shard: { directory: string; files: string[] } | undefined;
  try {
    if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('Only Linux x64 runners are supported.');
    const payload: unknown = JSON.parse(await readFile(requiredEnv('GITHUB_EVENT_PATH'), 'utf8'));
    const eligibility = eventEligibility(requiredEnv('GITHUB_EVENT_NAME'), payload, requiredEnv('GITHUB_REPOSITORY'));
    if (eligibility === 'unsupported') throw new NativeError('unsupported-workflow-event', 'policy');
    if (eligibility === 'fork') {
      core.warning('Fork pull requests are excluded. No evaluator, installer, or commenter was started.');
      Object.assign(report, { outcome: 'not-run', category: 'policy', code: 'fork-execution-excluded', executed: 0 });
      publishOutputs(report);
      let artifactId: number | undefined;
      if (!reportMode) {
        try {
          const artifact = await uploadReport(report, 7);
          artifactId = artifact.id;
          publishArtifactOutputs(artifact);
        }
        catch { core.setFailed('Required structured reporting failed: artifact upload did not complete.'); }
      }
      await writeSummary(report, artifactId);
      return;
    }
    if (process.env.GITHUB_EVENT_NAME === 'pull_request') {
      const number = object(payload).number;
      if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) {
        throw new NativeError('invalid-pull-request-number', 'policy');
      }
      pullNumber = number;
    }
    inputs = parseInputs((name) => core.getInput(name, { trimWhitespace: false }));
    report.reportId = inputs.reportId;
    let revision = checkoutRevision(requiredEnv('GITHUB_SHA'));
    let snapshotBase: string | undefined;
    if (!allMode && !reportMode && reportToken) throw new NativeError('report-token-only-valid-for-all-or-report', 'configuration');
    if (process.env.GITHUB_EVENT_NAME === 'workflow_run') {
      if (!inputs.sourceWorkflow) throw new NativeError('source-workflow-required', 'configuration');
      const verified = await verifyWorkflowRun(
        githubClient(githubToken || reportToken, requiredEnv('RUNNER_TEMP')), payload, report.repository,
        inputs.sourceWorkflow, requiredEnv('GITHUB_WORKFLOW_REF'), requiredEnv('GITHUB_WORKFLOW_SHA'),
        reportMode ? 'report' : 'execute',
      );
      report.source = verified.source;
      revision = verified.revision;
      snapshotBase = verified.snapshotBase;
      core.info('workflow_run results are published to the job summary and artifacts, not to PR comments.');
    } else if (inputs.sourceWorkflow) throw new NativeError('source-workflow-requires-workflow-run', 'configuration');
    if (reportMode) {
      if (copilotToken || inputs.credentialEnv.length || inputs.suite || inputs.evalPaths.length || inputs.tags.length ||
          Object.keys(inputs.overrides).length || inputs.uploadTranscripts || inputs.workingDirectory ||
          inputs.experiments.length) {
        throw new NativeError('report-command-does-not-accept-execution-inputs', 'configuration');
      }
      let primary: { id: number; digest: string; reportId: string | readonly string[]; command?: 'lint' | 'run' };
      let discoveredLint: ReportArtifact | undefined;
      if (inputs.sourceArtifactId !== undefined && inputs.sourceArtifactDigest) {
        primary = { id: inputs.sourceArtifactId, digest: inputs.sourceArtifactDigest, reportId: inputs.reportId };
      } else {
        const discovered = await discoverReportArtifacts(githubClient(githubToken || reportToken, requiredEnv('RUNNER_TEMP')), {
          repository: requiredEnv('GITHUB_REPOSITORY'), runId: positiveEnv('GITHUB_RUN_ID'),
          attempt: positiveEnv('GITHUB_RUN_ATTEMPT'), reportId: inputs.reportId,
        }, inputs.lintArtifactId === undefined);
        const lint = inputs.lintArtifactId !== undefined && inputs.lintArtifactDigest
          ? { id: inputs.lintArtifactId, digest: inputs.lintArtifactDigest }
          : discovered.lint;
        if (discovered.run) {
          primary = discovered.run;
          discoveredLint = discovered.lint;
        } else if (lint) {
          primary = { ...lint, reportId: [inputs.reportId, `${reportPrefix(inputs.reportId)}-lint`], command: 'lint' };
          core.warning('No run artifact was found for this attempt. Reporting lint only; this is not an evaluation pass.');
        } else throw new NativeError('report-artifacts-not-found', 'evidence');
      }
      const reportClient = process.env.GITHUB_EVENT_NAME === 'workflow_run'
        ? githubClient(githubToken || reportToken, requiredEnv('RUNNER_TEMP'))
        : undefined;
      const readEvidence = async (id: number, digest: string, name: string | readonly string[], command?: 'run' | 'lint') => {
        const evidence = await readReportArtifact(id, digest, name, revision, report.source, command);
        if (reportClient) {
          await verifyRecordedRevision(
            reportClient, requiredEnv('GITHUB_REPOSITORY'), evidence.revision, evidence.source, snapshotBase,
          );
        }
        return evidence;
      };
      const imported = await readEvidence(primary.id, primary.digest, primary.reportId, primary.command);
      if (imported.revision === 'unknown') {
        core.warning('The checkout revision is unknown; lint and baseline evidence cannot be combined with this report.');
      } else if (inputs.lintArtifactId !== undefined && primary.command !== 'lint') {
        if (!inputs.lintArtifactDigest) throw new NativeError('lint-artifact-identity-required', 'configuration');
        companion = {
          report: await readEvidence(inputs.lintArtifactId, inputs.lintArtifactDigest,
            [inputs.reportId, reportPrefix(inputs.reportId), `${reportPrefix(inputs.reportId)}-lint`], 'lint'),
          artifactId: inputs.lintArtifactId,
        };
      } else if (discoveredLint) {
        companion = {
          report: await readEvidence(discoveredLint.id, discoveredLint.digest, discoveredLint.reportId, 'lint'),
          artifactId: discoveredLint.id,
        };
      }
      if (imported.command === 'run' && imported.revision !== 'unknown') {
        if (inputs.baselineArtifactId !== undefined && inputs.baselineArtifactDigest) {
          const expectedBaselineId = inputs.baselineReportId
            ? [inputs.baselineReportId, reportPrefix(inputs.baselineReportId), `${reportPrefix(inputs.baselineReportId)}-run`]
            : [`${reportPrefix(inputs.reportId)}-baseline`, `${reportPrefix(inputs.reportId)}-baseline-run`];
          baseline = {
            report: await readEvidence(inputs.baselineArtifactId, inputs.baselineArtifactDigest, expectedBaselineId, 'run'),
            artifactId: inputs.baselineArtifactId,
          };
        } else if (inputs.baselineReportId) {
          const discoveredBaseline = await discoverReportArtifacts(githubClient(githubToken || reportToken, requiredEnv('RUNNER_TEMP')), {
            repository: requiredEnv('GITHUB_REPOSITORY'), runId: positiveEnv('GITHUB_RUN_ID'),
            attempt: positiveEnv('GITHUB_RUN_ATTEMPT'), reportId: inputs.baselineReportId,
          }, false);
          if (!discoveredBaseline.run) throw new NativeError('report-artifacts-not-found', 'evidence');
          baseline = {
            report: await readEvidence(discoveredBaseline.run.id, discoveredBaseline.run.digest, discoveredBaseline.run.reportId, 'run'),
            artifactId: discoveredBaseline.run.id,
          };
        }
      }
      if (baseline?.report.revision === 'unknown') {
        core.warning('The baseline checkout revision is unknown; its error is summarized separately without comparing it to the candidate.');
        await writeSummary(baseline.report, baseline.artifactId);
        baseline = undefined;
      }
      assertReportEvidence(reportPrefix(inputs.reportId), imported, primary.id, companion, baseline);
      publishOutputs(imported);
      if (pullNumber !== undefined) {
        try {
          await commentReport(imported, reportToken || githubToken, pullNumber, primary.id, companion, baseline);
        } catch (error) {
          core.setFailed(`Evals PR reporting failed: ${error instanceof NativeError ? error.code : 'comment-reporting-failed'}.`);
        }
      }
      await writeSummary(imported, primary.id, companion, baseline);
      return;
    }

    if (inputs.command === 'lint' && (inputs.suite || inputs.evalPaths.length || inputs.tags.length)) {
      core.warning('Lint scans all evals under working-directory. Suite, eval-paths and tags selectors are ignored for lint.');
    }
    const cwd = await projectDirectory(requiredEnv('GITHUB_WORKSPACE'), inputs.workingDirectory);
    await verifyCheckout(cwd, revision);
    report.revision = revision;
    nativeDirectory = await mkdtemp(join(requiredEnv('RUNNER_TEMP'), 'evals-native-'));
    const home = join(nativeDirectory, 'home');
    await mkdir(home, { mode: 0o700 });
    const correlationId = randomUUID();
    const experimentMode = inputs.experiments.length > 0;
    const merging = inputs.command === 'merge';
    // Experiments accept only the workers override; the experiment definition owns retries.
    const executionInputs: Inputs = allMode
      ? { ...inputs, command: 'run', overrides: experimentMode ? inputs.overrides : { maxRetries: 0, ...inputs.overrides } }
      : inputs;
    // Validate selection and credentials before acquisition or lint effects.
    if (!experimentMode) nativeArguments(executionInputs, cwd, nativeDirectory, 'selection-check');
    const env = nativeEnvironment(executionInputs, process.env, home, allMode || merging ? '' : reportToken,
      merging ? '' : copilotToken || (allMode && inputs.credentialEnv.length === 0 ? githubToken : ''), correlationId);
    const tools = join(requiredEnv('RUNNER_TEMP'), `evals-tools-${sha256(JSON.stringify([
      requiredEnv('GITHUB_RUN_ID'), requiredEnv('GITHUB_RUN_ATTEMPT'), requiredEnv('GITHUB_JOB'),
    ]))}`);
    report.category = 'dependency';
    report.code = 'vally-acquisition-failed';
    const release = await resolveRelease(inputs.vallyVersion, tools);
    const engine = await acquireEngine(release, tools);
    report.engine = {
      version: engine.version, sha256: engine.sha256,
      dependencySha256: engine.dependencySha256, lockSha256: engine.lockSha256,
    };
    await verifyCheckout(cwd, report.revision);
    if (await projectDirectory(requiredEnv('GITHUB_WORKSPACE'), inputs.workingDirectory) !== cwd) {
      throw new NativeError('project-directory-changed', 'policy');
    }
    report.category = 'execution';
    report.code = 'vally-execution-failed';
    report.selection = sha256(JSON.stringify(['lint', inputs.workingDirectory]));
    if (allMode) {
      const lintInputs: Inputs = { ...inputs, command: 'lint', evalPaths: [], tags: [], overrides: {}, credentialEnv: [] };
      delete lintInputs.suite;
      const lint = await runNative(lintInputs, engine, cwd, nativeDirectory,
        nativeEnvironment(lintInputs, process.env, home, '', '', correlationId));
      nativeFiles.push(...lint.files);
      Object.assign(report, lint.result);
      if (report.outcome === 'validated') {
        const lintReport = { ...report, reportId: `${reportPrefix(inputs.reportId)}-lint` };
        const saved = await uploadReport(lintReport, inputs.retentionDays);
        companion = { report: lintReport, artifactId: saved.id };
        core.setOutput('lint-artifact-id', saved.id);
        core.setOutput('lint-artifact-digest', saved.digest);
        report.category = 'policy';
        report.code = 'checkout-revision-changed';
        await verifyCheckout(cwd, report.revision);
        if (await projectDirectory(requiredEnv('GITHUB_WORKSPACE'), inputs.workingDirectory) !== cwd) {
          throw new NativeError('project-directory-changed', 'policy');
        }
      }
    }
    if (!allMode || report.outcome === 'validated') {
      report.command = executionInputs.command;
      report.outcome = 'error';
      report.completeness = 'unknown';
      report.code = 'vally-execution-failed';
      report.category = 'execution';
      delete report.executed;
      delete report.turns;
      delete report.durationMs;
      delete report.tokens;
      if (experimentMode) {
        report.command = 'run';
        report.selection = sha256(JSON.stringify([inputs.suite ?? '', inputs.evalPaths, inputs.tags, inputs.experiments]));
        const reportId = inputs.reportId;
        const experimentId = (experiment: string, skillVersions: readonly { path: string; commit: string }[]) =>
          experimentRunId(report.repository, positiveEnv('GITHUB_RUN_ID'), reportId, experiment, { revision: report.revision, skillVersions });
        if (merging) {
          const experiment = inputs.experiments[0]!;
          const skillVersions = await resolveSkillVersions(cwd, inputs.experiments);
          const shards = await downloadShards(githubToken, nativeDirectory, reportId);
          const operation = await mergeExperiment(engine, cwd, nativeDirectory, env, experiment, experimentId(experiment, skillVersions), shards);
          nativeFiles.push(...operation.files);
          Object.assign(report, operation.result);
        } else {
          // Refresh skill versions from local Git before every run so a cached checkout cannot go stale.
          const skillVersions = await prepareSkillVersions(cwd, inputs.experiments);
          const selected = inputs.experimentShard
            ? { ...inputs.experimentShard, runId: experimentId(inputs.experiments[0]!, skillVersions) }
            : undefined;
          const operation = await runExperiments(executionInputs, engine, cwd, nativeDirectory, env, selected);
          nativeFiles.push(...operation.files);
          Object.assign(report, operation.result);
          if (operation.shard) {
            const staged = join(nativeDirectory, `shard-staged-${randomUUID()}`);
            shard = { directory: staged, files: [await packShard(staged, await stageShard(operation.shard.directory, staged))] };
          }
        }
      } else {
        if (executionInputs.command === 'run') {
          report.selection = sha256(JSON.stringify([inputs.suite ?? '', inputs.evalPaths, inputs.tags]));
          if (inputs.suite) report.suite = inputs.suite;
        }
        const operation = await runNative(executionInputs, engine, cwd, nativeDirectory, env);
        nativeFiles.push(...operation.files);
        Object.assign(report, operation.result);
      }
    }
  } catch (error) {
    report.outcome = 'error';
    if (error instanceof NativeError) { report.category = error.category; report.code = error.code; }
    else if (error instanceof ReportingError) { report.category = 'evidence'; report.code = error.code; }
  }

  if (['error', 'failed', 'cancelled'].includes(report.outcome)) {
    core.setFailed(`Evals ${report.outcome}: ${report.code}. See the documented command requirements and local native diagnostics.`);
  }
  if (report.code === 'native-empty-selection') core.warning('Native evidence reports zero executed trials. This is not an evaluation pass.');
  publishOutputs(report);
  if (reportMode) {
    await writeSummary(report);
    return;
  }
  if (nativeDirectory) core.setOutput('native-diagnostics-path', nativeDirectory);
  let artifactId: number | undefined;
  if (inputs?.experimentShard) {
    // A shard is not a verdict: it publishes only allowlisted native evidence for merge, never a report artifact.
    if (shard) {
      try {
        const { index, total } = inputs.experimentShard;
        const uploaded = await new DefaultArtifactClient().uploadArtifact(
          shardArtifactName(inputs.reportId, report.workflowRunAttempt, index, total, shard.directory.slice(-6)),
          shard.files, shard.directory, { retentionDays: inputs.retentionDays },
        );
        if (!uploaded.id || !uploaded.digest) throw new Error('Shard artifact identity is missing.');
        core.setOutput('shard-artifact-id', uploaded.id);
        core.setOutput('shard-artifact-digest', uploaded.digest);
      } catch {
        core.setFailed('Required experiment shard upload failed; the merge step cannot produce a verdict.');
      }
    }
  } else {
    try {
      const artifact = await uploadReport(report, inputs?.retentionDays ?? 7);
      artifactId = artifact.id;
      publishArtifactOutputs(artifact);
    } catch {
      core.setFailed('Required structured reporting failed: artifact upload did not complete.');
    }
  }
  await writeSummary(report, artifactId, report.command === 'run' ? companion : undefined);
  if (allMode && pullNumber !== undefined) {
    try {
      await commentReport(report, reportToken || githubToken, pullNumber, artifactId, companion);
    } catch (error) {
      core.setFailed(`Evals PR reporting failed: ${error instanceof NativeError ? error.code : 'comment-reporting-failed'}.`);
    }
  }
  if (inputs?.uploadTranscripts && nativeDirectory && nativeFiles.length) {
    core.warning('Opt-in native JSONL/logs may contain prompts, source, tool output and secrets. Perfect redaction is not guaranteed.');
    try {
      for (const file of nativeFiles) {
        if (!(await lstat(file)).isFile()) throw new Error('Native transcript is not a regular file.');
      }
      await new DefaultArtifactClient().uploadArtifact(
        `evals-transcripts-${inputs.reportId}-${nativeDirectory.slice(-6)}`, nativeFiles, nativeDirectory,
        { retentionDays: inputs.retentionDays },
      );
    } catch {
      core.warning('Optional transcript upload failed. The native operation outcome is unchanged.');
    }
  }
}

const SHARD_BUNDLE_BYTES = 128 * 1024 * 1024;

async function downloadShards(token: string, directory: string, reportId: string): Promise<string[]> {
  const shards = await discoverShardArtifacts(githubClient(token, requiredEnv('RUNNER_TEMP')), {
    repository: requiredEnv('GITHUB_REPOSITORY'), runId: positiveEnv('GITHUB_RUN_ID'),
    attempt: positiveEnv('GITHUB_RUN_ATTEMPT'), reportId,
  });
  const client = new DefaultArtifactClient();
  const directories: string[] = [];
  for (const shard of shards) {
    const archive = join(directory, `shard-${shard.index}-of-${shard.total}-download`);
    const path = join(directory, `shard-${shard.index}-of-${shard.total}`);
    await mkdir(archive);
    await mkdir(path);
    const download = await client.downloadArtifact(shard.id, { path: archive, expectedHash: `sha256:${shard.digest}`, skipDecompress: true });
    if (download.digestMismatch || download.downloadPath !== archive) throw new NativeError('experiment-shard-digest-mismatch', 'evidence');
    const entries = await readdir(archive);
    if (entries.length !== 1) throw new NativeError('experiment-shard-content-invalid', 'evidence');
    let content: string;
    try {
      const file = await containedFile(archive, entries[0]!, SHARD_BUNDLE_BYTES + 65_536);
      content = extractSingleFileFromZip(await readFile(file), SHARD_BUNDLE, SHARD_BUNDLE_BYTES);
    } catch {
      throw new NativeError('experiment-shard-content-invalid', 'evidence');
    }
    await unpackShard(content, path);
    directories.push(path);
  }
  return directories;
}

function reportPrefix(id: string): string { return id.replace(/-(?:lint|run)$/, ''); }

async function commentReport(
  report: Report, token: string, pullNumber: number, artifactId?: number, companion?: Evidence, baseline?: Evidence,
): Promise<void> {
  if (report.revision === 'unknown') {
    core.warning('PR comment skipped because the checkout revision is unknown. See the job summary and structured artifact.');
    return;
  }
  try {
    const client = githubClient(token, requiredEnv('RUNNER_TEMP'));
    const context = {
      repository: report.repository, workflowRef: requiredEnv('GITHUB_WORKFLOW_REF'),
      workflowSha: requiredEnv('GITHUB_WORKFLOW_SHA'), job: requiredEnv('GITHUB_JOB'),
      reportId: reportPrefix(report.reportId), selection: report.selection,
      pullNumber, runId: report.workflowRunId,
      order: { runNumber: positiveEnv('GITHUB_RUN_NUMBER'), attempt: report.workflowRunAttempt },
    };
    const outcome = baseline
      ? await postReport(client, context, report, artifactId, companion, baseline)
      : await postReport(client, context, report, artifactId, companion);
    if (outcome === 'stale') core.warning('A newer run or attempt already owns this report comment.');
  } catch (error) {
    throw new NativeError(error instanceof ReportingError ? error.code : 'comment-reporting-failed', 'execution');
  }
}

async function writeSummary(
  report: Report, artifactId?: number, companion?: Evidence, baseline?: Evidence,
): Promise<void> {
  const runUrl = `https://github.com/${report.repository}/actions/runs/${report.workflowRunId}`;
  const body = renderReport(report, {
    runUrl,
    ...(artifactId !== undefined ? { artifactId } : {}),
    ...(companion ? { companion } : {}),
    ...(baseline ? { baseline } : {}),
  }) + renderRunDiagnostics(report);
  try {
    await core.summary.addRaw(body).write();
  } catch {
    core.warning('Job summary write failed. The report outcome is unchanged.');
  }
}

async function readCheckoutRevision(cwd: string): Promise<string> {
  const revision = await execute('git', ['-C', cwd, 'rev-parse', 'HEAD'], {
    env: inertEnvironment(process.env), timeout: 10_000, maxBuffer: 4096,
  });
  return checkoutRevision(revision.stdout);
}

async function verifyCheckout(cwd: string, expected: string): Promise<void> {
  if (await readCheckoutRevision(cwd) !== expected) throw new NativeError('checkout-revision-changed', 'policy');
}

async function uploadReport(report: Report, retentionDays: number): Promise<{ id: number; digest: string; path: string }> {
  const directory = await mkdtemp(join(requiredEnv('RUNNER_TEMP'), 'evals-report-'));
  const path = join(directory, 'report.json');
  await writeFile(path, structuredReport(report), { mode: 0o600 });
  let artifact;
  try {
    artifact = await new DefaultArtifactClient().uploadArtifact(
      reportArtifactName(report.reportId, report.command, report.workflowRunAttempt, directory.slice(-6)),
      [path], directory, { retentionDays },
    );
  } catch {
    throw new NativeError('structured-artifact-upload-failed', 'evidence');
  }
  if (!artifact.id || !artifact.digest) throw new NativeError('artifact-identity-missing', 'evidence');
  return { id: artifact.id, digest: artifact.digest, path };
}

async function readReportArtifact(
  artifactId: number, digest: string, reportId: string | readonly string[], revision: string,
  source: WorkflowRunSource | undefined, command?: 'lint' | 'run',
): Promise<Report> {
  const directory = await mkdtemp(join(requiredEnv('RUNNER_TEMP'), 'evals-report-download-'));
  try {
    const download = await new DefaultArtifactClient().downloadArtifact(artifactId, {
      path: directory, expectedHash: `sha256:${digest}`, skipDecompress: true,
    });
    if (download.digestMismatch || download.downloadPath !== directory) throw new NativeError('source-artifact-digest-mismatch', 'evidence');
    const entries = await readdir(directory);
    if (entries.length !== 1) throw new NativeError('source-artifact-content-invalid', 'evidence');
    let content: string;
    try {
      const path = await containedFile(directory, entries[0]!, 1024 * 1024 + 65_536);
      content = extractSingleFileFromZip(await readFile(path), 'report.json', 1024 * 1024);
    } catch {
      throw new NativeError('source-artifact-content-invalid', 'evidence');
    }
    const report = parseStructuredReport(content, {
      reportId, repository: requiredEnv('GITHUB_REPOSITORY'), workflowRunId: positiveEnv('GITHUB_RUN_ID'),
      workflowRunAttempt: positiveEnv('GITHUB_RUN_ATTEMPT'), revision, ...(source && { source }),
    });
    if (command !== undefined && report.command !== command) throw new NativeError('source-artifact-command-mismatch', 'evidence');
    return report;
  } finally { await rm(directory, { recursive: true, force: true }); }
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Required environment variable ${name} is missing.`);
  return value;
}

function positiveEnv(name: string): number {
  const value = Number(requiredEnv(name));
  if (!Number.isSafeInteger(value) || value < 1) throw new NativeError(`invalid-${name.toLowerCase().replaceAll('_', '-')}`, 'policy');
  return value;
}

function publishOutputs(report: Report): void {
  core.setOutput('outcome', report.outcome);
  core.setOutput('plan-completeness', report.completeness);
  if (report.executed !== undefined) core.setOutput('executed', report.executed);
  if (report.passed !== undefined) core.setOutput('passed', report.passed);
  if (report.failed !== undefined) core.setOutput('failed', report.failed);
  if (report.engine) core.setOutput('vally-version', report.engine.version);
}

function publishArtifactOutputs(artifact: { id: number; digest: string; path: string }): void {
  core.setOutput('result-path', artifact.path);
  core.setOutput('artifact-id', artifact.id);
  core.setOutput('artifact-digest', artifact.digest);
}
