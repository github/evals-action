import { randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { ExperimentShard, Inputs } from './inputs.js';
import { graderIdentity, invokeVally, NativeError, parseNativeEvidence, verifyEngine, type Invoke, type NativeResult } from './native.js';
import { inertEnvironment } from './policy.js';
import { sha256, type EngineIdentity } from './tooling.js';

export interface ExperimentOutcome {
  result: NativeResult;
  files: string[];
  /** Set only for a completed shard: the native shard directory awaiting upload. */
  shard?: { directory: string; trials: number };
}

type Kind = 'run' | 'shard' | 'merge';
interface Entry { label: string; directory: string; exit: number; runId: string; shard: string }

export interface ExperimentInputs { revision: string; skillVersions: readonly { path: string; commit: string }[] }

/**
 * Stable across attempts so a partial rerun of failed shards still merges with earlier shards. The checkout revision
 * and skill-version commits are part of the identity so shards run against different inputs can never merge.
 */
export function experimentRunId(
  repository: string, workflowRunId: number, reportId: string, experiment: string, inputs: ExperimentInputs,
): string {
  const versions = inputs.skillVersions.map(({ path, commit }) => [path, commit]).sort(([a], [b]) => a! < b! ? -1 : a! > b! ? 1 : 0);
  return sha256(JSON.stringify(['evals-action-experiment', repository, workflowRunId, reportId, experiment, inputs.revision, versions]))
    .slice(0, 32);
}

// Runs inside the acquired engine's dependency graph so the verdict is Vally's own summarizer
// applied to Vally's own artifacts. The action only projects it into the native JSONL contract.
const verdictScript = String.raw`
import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
class Rejected extends Error {}
const reject = (code) => { throw new Rejected(code); };
const json = async (file, code) => {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return reject(code); }
};
const strings = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');
const sameSet = (left, right) => left.size === right.size && [...left].every((item) => right.has(item));
try {
  const [, cli, runId, reportDirectory, kind, ...rest] = process.argv.slice(2);
  const vally = await import(pathToFileURL(createRequire(cli).resolve('@microsoft/vally')).href);
  const trials = [];
  const evals = [];
  let passed = true;
  let hadExecutionErrors = false;
  let hadGradingErrors = false;
  for (let index = 0; index < rest.length; index += 5) {
    const [label, directory, exitText, expectedRunId, shardSpec] = rest.slice(index, index + 5);
    const manifest = await json(join(directory, kind === 'merge' ? 'experiment-manifest.json' : 'shard-manifest.json'), 'native-experiment-manifest-missing');
    const experiment = manifest?.experiment;
    if (manifest?.type !== (kind === 'merge' ? 'experiment-manifest' : 'experiment-shard-manifest') ||
        typeof experiment?.name !== 'string' || !strings(experiment.variantNames) || !experiment.variantNames.length) {
      reject('native-experiment-manifest-invalid');
    }
    if (experiment.runId !== expectedRunId) reject('native-experiment-run-id-mismatch');
    let completed;
    if (kind !== 'merge') {
      const shard = manifest.shard;
      if (!shard || shard.status !== 'complete' || !strings(shard.selectedShardKeys) || !strings(shard.completedShardKeys) ||
          String(shard.index) + '/' + String(shard.total) !== shardSpec) reject('native-experiment-shard-incomplete');
      completed = new Set(shard.completedShardKeys);
      if (completed.size !== shard.completedShardKeys.length || !sameSet(completed, new Set(shard.selectedShardKeys))) {
        reject('native-experiment-shard-incomplete');
      }
    }
    const snapshot = await json(join(directory, 'plan-snapshot.json'), 'native-experiment-plan-missing');
    if (!Array.isArray(snapshot?.evals) || snapshot.evals.some((entry) => !experiment.variantNames.includes(entry?.variant))) {
      reject('native-experiment-plan-invalid');
    }
    const records = [];
    const keys = new Set();
    for (const variant of experiment.variantNames) {
      const variantDirectory = join(directory, vally.sanitizePath(variant));
      let text;
      try {
        text = await readFile(join(variantDirectory, 'results.jsonl'), 'utf8');
        if (!(await stat(join(variantDirectory, 'run-summary.jsonl'))).isFile()) throw new Error('missing');
      } catch { reject('native-experiment-variant-missing'); }
      for (const line of text.split(/\r?\n/).filter((line) => line.trim())) {
        let record;
        try { record = JSON.parse(line); } catch { reject('native-experiment-results-malformed'); }
        if (record?.type !== 'trial-result') continue;
        if (record.variant !== variant || typeof record.shardKey !== 'string' || keys.has(record.shardKey) ||
            record.experiment?.runId !== expectedRunId || typeof record.experiment?.evalFile !== 'string') {
          reject('native-experiment-results-invalid');
        }
        keys.add(record.shardKey);
        records.push(record);
      }
    }
    if (completed && !sameSet(keys, completed)) reject('native-experiment-shard-keys-mismatch');
    if (kind === 'shard') {
      trials.push(records.filter((record) => record.status !== 'skipped').length);
      continue;
    }
    let results;
    try { results = records.map((record) => vally.trialRecordToResult(record)); } catch { reject('native-experiment-results-invalid'); }
    const summary = await vally.renderOutcomeReport(
      vally.outcomeInputsFromSnapshot(snapshot, results), join(reportDirectory, 'report-' + String(index / 5) + '.md'), runId,
    );
    const exit = Number(exitText);
    passed &&= summary.passed;
    hadExecutionErrors ||= summary.hadExecutionErrors || (exit !== 0 && summary.passed);
    hadGradingErrors ||= summary.hadGradingErrors === true;
    const scope = (file) => label + '#' + file;
    const display = (name, variant) => experiment.name + ' · ' + variant + ' · ' + name;
    for (const record of records) {
      trials.push({
        type: 'trial-result', runId, itemId: scope(record.shardKey), evalName: display(record.evalName, record.variant),
        evalFilePath: scope(record.experiment.evalFile), variant: record.variant, stimulus: record.stimulus,
        ...(record.model !== undefined && { model: record.model }),
        trialIndex: record.trialIndex, totalTrials: record.totalTrials, status: record.status, durationMs: record.durationMs,
        ...(record.error !== undefined && { error: record.error }),
        gradeResult: record.gradeResult, trajectory: record.trajectory,
      });
    }
    for (const entry of summary.evals) {
      evals.push({
        name: display(entry.evalName, entry.variant), evalFilePath: scope(entry.evalFilePath), variant: entry.variant,
        ...(entry.model && { model: entry.model }),
        passed: entry.passed, hadExecutionErrors: entry.hadExecutionErrors ?? false, hadGradingErrors: entry.hadGradingErrors ?? false,
        ...(entry.error && { error: entry.error }),
        ...(entry.scoringApplied && { overallScore: entry.overallScore, threshold: entry.threshold }),
        scoringApplied: entry.scoringApplied, stimuliRun: entry.stimuliRun, stimuliTotal: entry.stimuliTotal,
        ...(entry.stimuliSkipped > 0 && { stimuliSkipped: entry.stimuliSkipped }),
        durationMs: entry.durationMs,
      });
    }
  }
  if (kind === 'shard') {
    process.stdout.write(JSON.stringify({ type: 'shard-summary', trials: trials.reduce((sum, count) => sum + count, 0) }) + '\n');
  } else {
    for (const trial of trials) process.stdout.write(JSON.stringify(trial) + '\n');
    process.stdout.write(JSON.stringify({ type: 'run-summary', runId, passed, hadExecutionErrors, hadGradingErrors, evals }) + '\n');
  }
} catch (error) {
  process.stderr.write((error instanceof Rejected ? error.message : 'native-experiment-evidence-invalid') + '\n');
  process.exitCode = 2;
}
`;

const cancelled = (files: string[]): ExperimentOutcome => ({
  result: { outcome: 'cancelled', completeness: 'partial', category: 'execution', code: 'native-cancelled' }, files,
});
const failure = (code: string, category: NativeResult['category'], runId?: string): NativeResult => ({
  outcome: 'error', completeness: 'partial', category, code, ...(runId ? { nativeRunId: runId } : {}),
});

async function onlyDirectory(parent: string): Promise<string | undefined> {
  let entries;
  try { entries = await readdir(parent, { withFileTypes: true }); } catch { return undefined; }
  return entries.length === 1 && entries[0]!.isDirectory() ? join(parent, entries[0]!.name) : undefined;
}

async function verdict(
  engine: EngineIdentity, kind: Kind, entries: Entry[], runId: string, cwd: string, env: NodeJS.ProcessEnv,
  directory: string, invoke: Invoke,
): Promise<{ result?: NativeResult; trials?: number; files: string[] }> {
  const script = join(directory, `experiment-verdict-${randomUUID()}.mjs`);
  const reports = join(directory, `experiment-reports-${randomUUID()}`);
  await writeFile(script, verdictScript, { flag: 'wx', mode: 0o600 });
  await mkdir(reports);
  const args = ['verdict', engine.entry, runId, reports, kind,
    ...entries.flatMap((entry) => [entry.label, entry.directory, String(entry.exit), entry.runId, entry.shard])];
  const child = await invoke({ ...engine, entry: script }, args, cwd, { ...inertEnvironment(env), HOME: env.HOME }, directory);
  const files = [child.stdout, child.stderr];
  if (child.cancelled) return { result: cancelled([]).result, files };
  if (child.code !== 0) {
    const code = (await readFile(child.stderr, 'utf8')).trim().split(/\r?\n/).at(-1) ?? '';
    return { result: failure(/^native-experiment-[a-z-]{1,64}$/.test(code) ? code : 'native-experiment-verdict-failed', 'evidence', runId), files };
  }
  if ((await stat(child.stdout)).size > 64 * 1024 * 1024) return { result: failure('native-evidence-exceeds-64mb', 'evidence', runId), files };
  const text = await readFile(child.stdout, 'utf8');
  if (kind === 'shard') {
    let trials: unknown;
    try { trials = (JSON.parse(text) as { trials?: unknown }).trials; } catch { /* rejected below */ }
    if (typeof trials !== 'number' || !Number.isSafeInteger(trials) || trials < 0) {
      return { result: failure('native-experiment-evidence-invalid', 'evidence', runId), files };
    }
    return { trials, files };
  }
  try {
    return { result: parseNativeEvidence(text, runId, entries.every((entry) => entry.exit === 0) ? 0 : 1), files };
  } catch (error) {
    if (!(error instanceof NativeError)) throw error;
    return { result: failure(error.code, error.category, runId), files };
  }
}

/** Runs each experiment (or one shard of one experiment) and reads Vally's verdict from its artifacts. */
export async function runExperiments(
  inputs: Inputs, engine: EngineIdentity, cwd: string, directory: string, env: NodeJS.ProcessEnv,
  shard?: ExperimentShard & { runId: string }, invoke: Invoke = invokeVally,
): Promise<ExperimentOutcome> {
  if (!inputs.experiments.length || (shard && inputs.experiments.length !== 1)) throw new NativeError('experiment-selection-invalid');
  const version = await verifyEngine(engine, cwd, env, directory, invoke);
  const files = [version.stdout, version.stderr];
  if (version.cancelled) return cancelled(files);
  const runId = shard?.runId ?? randomUUID();
  const entries: Entry[] = [];
  for (const [index, experiment] of inputs.experiments.entries()) {
    const output = join(directory, `experiment-${index}-${randomUUID()}`);
    await mkdir(output);
    const entryRunId = shard ? shard.runId : randomUUID();
    const args = ['experiment', 'run', resolve(cwd, experiment), `--output-dir=${output}`, `--run-id=${entryRunId}`];
    if (shard) args.push(`--shard=${shard.index}/${shard.total}`);
    else args.push('--require-pass');
    if (inputs.overrides.workers !== undefined) args.push(`--workers=${inputs.overrides.workers}`);
    const child = await invoke(engine, args, cwd, env, directory);
    files.push(child.stdout, child.stderr);
    if (child.cancelled) return cancelled(files);
    const runDirectory = await onlyDirectory(shard ? join(output, entryRunId) : output);
    if (!runDirectory) {
      return { result: failure(child.code === 0 ? 'native-experiment-output-missing' : 'native-process-failed', child.code === 0 ? 'evidence' : 'execution', runId), files };
    }
    // A shard has no verdict of its own; any nonzero exit is an execution error.
    if (shard && child.code !== 0) return { result: failure('native-process-failed', 'execution', runId), files };
    entries.push({
      label: experiment, directory: runDirectory, exit: child.code ?? 1, runId: entryRunId,
      shard: shard ? `${shard.index}/${shard.total}` : '1/1',
    });
  }
  const checked = await verdict(engine, shard ? 'shard' : 'run', entries, runId, cwd, env, directory, invoke);
  files.push(...checked.files);
  if (checked.result) return { result: checked.result, files };
  return {
    result: {
      outcome: 'not-run', completeness: 'partial', category: 'none', code: 'native-experiment-shard-complete',
      executed: checked.trials!, nativeRunId: runId,
    },
    files, shard: { directory: entries[0]!.directory, trials: checked.trials! },
  };
}

/** Merges downloaded shard directories with Vally and reads the merged verdict. */
export async function mergeExperiment(
  engine: EngineIdentity, cwd: string, directory: string, env: NodeJS.ProcessEnv, experiment: string, runId: string,
  shards: readonly string[], invoke: Invoke = invokeVally,
): Promise<ExperimentOutcome> {
  if (!shards.length) throw new NativeError('experiment-shards-not-found', 'evidence');
  const version = await verifyEngine(engine, cwd, env, directory, invoke);
  const files = [version.stdout, version.stderr];
  if (version.cancelled) return cancelled(files);
  const output = join(directory, `experiment-merge-${randomUUID()}`);
  const child = await invoke(engine, ['experiment', 'merge', ...shards, `--output-dir=${output}`, '--require-pass'], cwd, env, directory);
  files.push(child.stdout, child.stderr);
  if (child.cancelled) return cancelled(files);
  try {
    if (!(await stat(output)).isDirectory()) throw new Error('missing');
  } catch {
    return { result: failure(child.code === 0 ? 'native-experiment-output-missing' : 'native-process-failed', child.code === 0 ? 'evidence' : 'execution', runId), files };
  }
  const checked = await verdict(engine, 'merge', [{ label: experiment, directory: output, exit: child.code ?? 1, runId, shard: '' }],
    runId, cwd, env, directory, invoke);
  files.push(...checked.files);
  return { result: checked.result ?? failure('native-experiment-evidence-invalid', 'evidence', runId), files };
}

const gradeKeys = [
  'kind', 'passed', 'score', 'status', 'mustPass', 'timestamp', 'weight', 'threshold', 'stimulusName', 'trajectoryId',
] as const;
const metadataKeys = ['model', 'executor', 'startedAt', 'completedAt'] as const;

function shardObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new NativeError('native-experiment-results-malformed', 'evidence');
  return value as Record<string, unknown>;
}

function pick(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const key of keys) if (key in source) picked[key] = source[key];
  return picked;
}

// Keeps only the structural grade fields Vally's merge verdict reads; free-form evidence and grader metadata are dropped.
function projectGrade(grade: unknown): unknown {
  if (grade === null) return null;
  const source = shardObject(grade);
  const { configuredName, graderType } = graderIdentity(source);
  const projected: Record<string, unknown> = {
    ...pick(source, gradeKeys), configuredName, graderType, name: configuredName ?? graderType ?? 'grade',
  };
  if (typeof source.evidence === 'string') projected.evidence = '';
  if (Array.isArray(source.details)) projected.details = source.details.map(projectGrade);
  return projected;
}

function parseShardRecord(text: string): Record<string, unknown> {
  let record: unknown;
  try { record = JSON.parse(text); } catch { throw new NativeError('native-experiment-results-malformed', 'evidence'); }
  return shardObject(record);
}

function experimentIdentity(value: unknown) {
  return pick(shardObject(value), ['name', 'runId', 'variant', 'baseline', 'evalFile', 'evalHash', 'configHash']);
}

function projectTrial(line: string): string {
  const record = parseShardRecord(line);
  const { trajectory, gradeResult } = record;
  const projected = pick(record, ['type', 'runId', 'evalName', 'variant', 'stimulus', 'shardKey',
    'model', 'trialIndex', 'totalTrials', 'status', 'durationMs']);
  // Keep both trial identifiers for native readers without the checkout path embedded in itemId.
  projected.itemId = record.shardKey;
  if (record.experiment !== undefined) projected.experiment = experimentIdentity(record.experiment);
  if (record.error !== undefined) projected.error = 'redacted';
  if ('gradeResult' in record) projected.gradeResult = projectGrade(gradeResult);
  if (trajectory !== undefined && trajectory !== null) {
    const source = shardObject(trajectory);
    const metadata = source.metadata && typeof source.metadata === 'object' ? source.metadata as Record<string, unknown> : {};
    projected.trajectory = {
      ...pick(source, ['id', 'metrics', 'endReason']), output: '', events: [], metadata: pick(metadata, metadataKeys),
    };
  } else if ('trajectory' in record) projected.trajectory = trajectory;
  return JSON.stringify(projected);
}

// Vally checks snapshot equality across shards and uses grader presence for scoring.
// Preserve both without publishing grader configs, environments or diagnostic text.
function projectPlan(text: string): string {
  const plan = parseShardRecord(text);
  const projected = pick(plan, ['type', 'version', 'planDigest', 'vallyVersion']);
  projected.diagnostics = [];
  if (!Array.isArray(plan.evals)) throw new NativeError('native-experiment-plan-invalid', 'evidence');
  projected.evals = plan.evals.map((entry: unknown) => {
    const item = shardObject(entry);
    const result = pick(item, ['evalName', 'evalFile', 'variant', 'model', 'plannedStimulusCount',
      'inputStimulusCount', 'plannedStimulusNames', 'runs', 'threshold']);
    if (item.failure) result.failure = 'redacted';
    if (!Array.isArray(item.stimuli)) throw new NativeError('native-experiment-plan-invalid', 'evidence');
    result.stimuli = item.stimuli.map((value: unknown) => {
      const { name, graders } = shardObject(value);
      if (!Array.isArray(graders)) throw new NativeError('native-experiment-plan-invalid', 'evidence');
      return { name, graders: graders.map((grader: unknown) => pick(shardObject(grader), ['type'])) };
    });
    return result;
  });
  return JSON.stringify(projected);
}

function projectSummary(line: string): string {
  const record = parseShardRecord(line);
  const projected = pick(record, ['type', 'runId', 'variant', 'evalFile', 'evalHash',
    'configHash', 'experimentFile', 'experimentHash', 'vallyVersion', 'timestamp']);
  if (record.experiment !== undefined) {
    projected.experiment = typeof record.experiment === 'string' ? record.experiment : experimentIdentity(record.experiment);
  }
  return JSON.stringify(projected);
}

/**
 * Stages the shard artifacts that `vally experiment merge` reads. Trial records are projected so the default shard
 * artifact never carries trial content; raw native evidence is uploaded only with `upload-transcripts`.
 */
export async function stageShard(shard: string, destination: string): Promise<string[]> {
  const files: string[] = [];
  const source = async (from: string) => {
    const info = await lstat(from);
    if (!info.isFile()) throw new NativeError('native-experiment-shard-file-invalid', 'evidence');
  };
  const copy = async (from: string, to: string) => {
    await source(from);
    await copyFile(from, to);
    files.push(to);
  };
  await mkdir(destination, { recursive: true });
  const plan = join(shard, 'plan-snapshot.json');
  await source(plan);
  const snapshot = join(destination, 'plan-snapshot.json');
  await writeFile(snapshot, projectPlan(await readFile(plan, 'utf8')), { flag: 'wx' });
  files.push(snapshot);
  await copy(join(shard, 'shard-manifest.json'), join(destination, 'shard-manifest.json'));
  for (const entry of await readdir(shard, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const variant = join(shard, entry.name);
    const names = new Set(await readdir(variant));
    if (!names.has('results.jsonl') || !names.has('run-summary.jsonl')) continue;
    await mkdir(join(destination, entry.name));
    for (const [file, project] of [['results.jsonl', projectTrial], ['run-summary.jsonl', projectSummary]] as const) {
      const path = join(variant, file);
      await source(path);
      const lines = (await readFile(path, 'utf8')).split(/\r?\n/).filter((line) => line.trim());
      const staged = join(destination, entry.name, file);
      await writeFile(staged, lines.map(project).join('\n') + (lines.length ? '\n' : ''), { flag: 'wx' });
      files.push(staged);
    }
  }
  return files;
}

export const SHARD_BUNDLE = 'shard.json';
const SHARD_FILE = /^(?:plan-snapshot\.json|shard-manifest\.json|(?!\.\.?\/)[^/\\:\0]+\/(?:results|run-summary)\.jsonl)$/;

/**
 * Packs staged shard files into one bundle so the artifact is a single-entry ZIP that the bundled reader can verify
 * without a general-purpose unzip dependency.
 */
export async function packShard(directory: string, files: readonly string[]): Promise<string> {
  const entries: Record<string, string> = {};
  for (const file of files) entries[relative(directory, file).split(sep).join('/')] = await readFile(file, 'utf8');
  const bundle = join(directory, SHARD_BUNDLE);
  await writeFile(bundle, JSON.stringify({ schemaVersion: 1, files: entries }), { flag: 'wx' });
  return bundle;
}

export async function unpackShard(content: string, destination: string): Promise<void> {
  let files: unknown;
  try { files = (JSON.parse(content) as { schemaVersion?: unknown; files?: unknown }).files; } catch { files = undefined; }
  if (!files || typeof files !== 'object' || Array.isArray(files)) throw new NativeError('experiment-shard-content-invalid', 'evidence');
  for (const [name, text] of Object.entries(files)) {
    if (!SHARD_FILE.test(name) || typeof text !== 'string') throw new NativeError('experiment-shard-content-invalid', 'evidence');
    const path = join(destination, ...name.split('/'));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text, { flag: 'wx' });
  }
}
