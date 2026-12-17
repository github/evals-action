export type Command = 'all' | 'lint' | 'plan' | 'run' | 'merge' | 'report';
export const DEFAULT_VALLY_VERSION = 'latest';
export type InputReader = (name: string) => string;
export interface ExperimentShard { index: number; total: number }
export interface Inputs {
  command: Command;
  workingDirectory: string;
  suite?: string;
  evalPaths: string[];
  tags: string[];
  experiments: string[];
  experimentShard?: ExperimentShard;
  vallyVersion: string;
  overrides: { model?: string; runs?: number; workers?: number; timeout?: number; maxRetries?: number };
  reportId: string;
  sourceWorkflow?: string;
  sourceArtifactId?: number;
  sourceArtifactDigest?: string;
  lintArtifactId?: number;
  lintArtifactDigest?: string;
  baselineReportId?: string;
  baselineArtifactId?: number;
  baselineArtifactDigest?: string;
  uploadTranscripts: boolean;
  retentionDays: number;
  credentialEnv: string[];
}

export function exactVersion(value: string): boolean {
  return /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value);
}

export function parseInputs(read: InputReader): Inputs {
  const raw = (name: string) => {
    const value = read(name);
    // eslint-disable-next-line no-control-regex -- Reject embedded control characters at the input boundary.
    if (/[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) throw new Error(`Invalid control character in ${name}.`);
    return value;
  };
  const text = (name: string) => raw(name).trim();
  const integer = (name: string, minimum: number): number | undefined => {
    const value = text(name);
    if (!value) return undefined;
    const number = Number(value);
    if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(number) || number < minimum) {
      throw new Error(`Input ${name} must be an integer >= ${minimum}.`);
    }
    return number;
  };
  const boolean = (name: string) => {
    const value = text(name) || 'false';
    if (value !== 'true' && value !== 'false') throw new Error(`Input ${name} must be true or false.`);
    return value === 'true';
  };
  const lines = (name: string) => text(name).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const commandValue = text('command') || 'all';
  if (!['all', 'lint', 'plan', 'run', 'merge', 'report'].includes(commandValue)) {
    throw new Error('Invalid command; use all, lint, plan, run, merge, or report.');
  }
  const command = commandValue as Command;
  const workingDirectory = raw('working-directory');
  if (command !== 'report' && !workingDirectory) throw new Error('Input working-directory is required.');
  const suite = text('suite');
  const evalPaths = raw('eval-paths').split(/\r?\n/).filter((line) => line !== '');
  const tags = lines('tags');
  const experiments = lines('experiments');
  for (const path of experiments) {
    const segments = path.split(/[\\/]/);
    if (/^(?:[\\/]|[A-Za-z]:)/.test(path) || segments.some((segment) => segment === '..') ||
        !/\.experiment\.ya?ml$/.test(path) || new Set(experiments).size !== experiments.length) {
      throw new Error('Input experiments must list distinct project-relative *.experiment.yaml or *.experiment.yml paths.');
    }
  }
  const shardValue = text('experiment-shard');
  let experimentShard: ExperimentShard | undefined;
  if (shardValue) {
    const match = /^([1-9]\d{0,2})\/([1-9]\d{0,2})$/.exec(shardValue);
    if (!match || Number(match[1]) > Number(match[2])) throw new Error('Input experiment-shard must be i/n with 1 <= i <= n <= 999.');
    experimentShard = { index: Number(match[1]), total: Number(match[2]) };
  }
  if (experiments.length && (suite || evalPaths.length || tags.length)) {
    throw new Error('Input experiments cannot combine with suite, eval-paths, or tags. Use a separate step and report-id.');
  }
  if (experiments.length && ['lint', 'plan'].includes(command)) {
    throw new Error('Input experiments requires command all, run, or merge.');
  }
  if (command === 'merge' && experiments.length !== 1) throw new Error('Command merge requires exactly one experiments path.');
  if (experimentShard && (command !== 'run' || experiments.length !== 1)) {
    throw new Error('Input experiment-shard requires command run with exactly one experiments path.');
  }
  if (['all', 'plan', 'run'].includes(command) && !suite && !evalPaths.length && !tags.length && !experiments.length) {
    throw new Error('Explicit suite, eval-paths, tags, or experiments selection is required.');
  }
  const vallyVersion = text('vally-version') || DEFAULT_VALLY_VERSION;
  if (vallyVersion !== 'latest' && !exactVersion(vallyVersion)) throw new Error('vally-version must be latest or an exact stable version.');
  const reportId = text('report-id') || 'evals';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(reportId)) throw new Error('report-id must be 1-64 letters, digits, underscores or hyphens.');
  if (command === 'all' && reportId.replace(/-(?:lint|run)$/, '').length > 59) {
    throw new Error('report-id prefix must be at most 59 characters for all mode.');
  }
  const sourceWorkflow = raw('source-workflow');
  if (sourceWorkflow && !/^\.github\/workflows\/[^/\\]+\.ya?ml$/u.test(sourceWorkflow)) {
    throw new Error('Input source-workflow must be a literal workflow file path.');
  }
  const sourceArtifactId = integer('source-artifact-id', 1);
  const sourceArtifactDigest = text('source-artifact-digest');
  const lintArtifactId = integer('lint-artifact-id', 1);
  const lintArtifactDigest = text('lint-artifact-digest');
  const baselineReportId = text('baseline-report-id');
  const baselineArtifactId = integer('baseline-artifact-id', 1);
  const baselineArtifactDigest = text('baseline-artifact-digest');
  if (baselineReportId && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(baselineReportId)) {
    throw new Error('baseline-report-id must be 1-64 letters, digits, underscores or hyphens.');
  }
  if (baselineReportId && baselineReportId.replace(/-(?:lint|run)$/, '') === reportId.replace(/-(?:lint|run)$/, '')) {
    throw new Error('baseline-report-id must be distinct from report-id.');
  }
  if (sourceArtifactDigest && !/^[a-f0-9]{64}$/.test(sourceArtifactDigest)) {
    throw new Error('Input source-artifact-digest must be a SHA-256 artifact digest.');
  }
  if (lintArtifactDigest && !/^[a-f0-9]{64}$/.test(lintArtifactDigest)) {
    throw new Error('Input lint-artifact-digest must be a SHA-256 artifact digest.');
  }
  if (baselineArtifactDigest && !/^[a-f0-9]{64}$/.test(baselineArtifactDigest)) {
    throw new Error('Input baseline-artifact-digest must be a SHA-256 artifact digest.');
  }
  if ((lintArtifactId !== undefined) !== Boolean(lintArtifactDigest)) {
    throw new Error('Inputs lint-artifact-id and lint-artifact-digest must be provided together.');
  }
  if ((sourceArtifactId !== undefined) !== Boolean(sourceArtifactDigest)) {
    throw new Error('Inputs source-artifact-id and source-artifact-digest must be provided together.');
  }
  if ((baselineArtifactId !== undefined) !== Boolean(baselineArtifactDigest)) {
    throw new Error('Inputs baseline-artifact-id and baseline-artifact-digest must be provided together.');
  }
  if (command !== 'report' && (sourceArtifactId !== undefined || sourceArtifactDigest ||
      lintArtifactId !== undefined || lintArtifactDigest ||
      baselineReportId || baselineArtifactId !== undefined || baselineArtifactDigest)) {
    throw new Error('Artifact identity inputs are only valid for report.');
  }
  if (lintArtifactId !== undefined && lintArtifactId === sourceArtifactId) {
    throw new Error('Lint and primary report artifacts must be distinct.');
  }
  if (baselineArtifactId !== undefined &&
      (baselineArtifactId === sourceArtifactId || baselineArtifactId === lintArtifactId)) {
    throw new Error('Baseline report artifact must be distinct from primary and lint artifacts.');
  }
  const retentionDays = integer('artifact-retention-days', 1) ?? 7;
  if (retentionDays > 90) throw new Error('artifact-retention-days must not exceed 90.');
  const overrides: Inputs['overrides'] = {};
  const model = text('model');
  if (model) overrides.model = model;
  for (const [input, key, minimum] of [
    ['runs', 'runs', 1], ['workers', 'workers', 1], ['timeout', 'timeout', 1], ['max-retries', 'maxRetries', 0],
  ] as const) {
    const value = integer(input, minimum);
    if (value !== undefined) overrides[key] = value;
  }
  if (experiments.length && Object.keys(overrides).some((key) => key !== 'workers' || command === 'merge')) {
    throw new Error('Experiments support only the workers override, and merge accepts no execution overrides.');
  }
  return {
    command, workingDirectory, ...(suite ? { suite } : {}), evalPaths, tags, experiments,
    ...(experimentShard ? { experimentShard } : {}), vallyVersion, overrides,
    reportId, ...(sourceWorkflow ? { sourceWorkflow } : {}), ...(sourceArtifactId !== undefined ? { sourceArtifactId } : {}),
    ...(sourceArtifactDigest ? { sourceArtifactDigest } : {}),
    ...(lintArtifactId !== undefined ? { lintArtifactId, lintArtifactDigest } : {}),
    ...(baselineReportId ? { baselineReportId } : {}),
    ...(baselineArtifactId !== undefined ? { baselineArtifactId, baselineArtifactDigest } : {}),
    uploadTranscripts: boolean('upload-transcripts'), retentionDays,
    credentialEnv: lines('credential-env'),
  };
}
