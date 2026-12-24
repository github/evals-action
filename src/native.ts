import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { open, readFile, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import type { Inputs } from './inputs.js';
import { inertEnvironment, object } from './policy.js';
import { maxFailureRows, maxFailureTrials, type Report, type ReportTokens } from './reporting.js';
import { sha256, type EngineIdentity } from './tooling.js';

export class NativeError extends Error {
  constructor(public readonly code: string, public readonly category: Report['category'] = 'configuration') { super(code); }
}

const CALLER_TELEMETRY_KEYS = [
  'VALLY_TELEMETRY_CALLER',
  'VALLY_TELEMETRY_CALLER_VERSION',
  'VALLY_TELEMETRY_CALLER_HOST',
  'VALLY_TELEMETRY_CALLER_SURFACE',
  'VALLY_TELEMETRY_CORRELATION_ID',
] as const;
const CALLER_VERSION_MAX_LENGTH = 32;
const CALLER_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isTelemetryOptedOut(source: NodeJS.ProcessEnv): boolean {
  const doNotTrack = source.DO_NOT_TRACK?.trim().toLowerCase();
  if (doNotTrack === '1' || doNotTrack === 'true') return true;
  const vallyOptOut = source.VALLY_TELEMETRY_OPTOUT?.trim().toLowerCase();
  if (vallyOptOut === '1' || vallyOptOut === 'true' || vallyOptOut === 'yes') return true;
  const otelDisabled = source.OTEL_SDK_DISABLED?.trim().toLowerCase();
  return otelDisabled === 'true';
}

export function sanitizeCallerVersion(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().replace(/^refs\/tags\//, '').replace(/^v/, '');
  if (!normalized || normalized.length > CALLER_VERSION_MAX_LENGTH || !CALLER_VERSION.test(normalized)) {
    return undefined;
  }
  return normalized;
}

export function sanitizeCorrelationId(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toLowerCase();
  return UUID_V4.test(normalized) ? normalized : undefined;
}

export function callerTelemetryEnvironment(
  source: NodeJS.ProcessEnv, correlationId?: string,
): Partial<Record<(typeof CALLER_TELEMETRY_KEYS)[number], string>> {
  if (isTelemetryOptedOut(source)) return {};
  const version = sanitizeCallerVersion(source.GITHUB_ACTION_REF);
  const resolvedCorrelationId =
    sanitizeCorrelationId(source.VALLY_TELEMETRY_CORRELATION_ID) ??
    sanitizeCorrelationId(correlationId) ??
    randomUUID();
  return {
    VALLY_TELEMETRY_CALLER: 'evals-action',
    ...(version ? { VALLY_TELEMETRY_CALLER_VERSION: version } : {}),
    VALLY_TELEMETRY_CALLER_HOST: 'github-actions',
    VALLY_TELEMETRY_CALLER_SURFACE: 'cli',
    VALLY_TELEMETRY_CORRELATION_ID: resolvedCorrelationId,
  };
}
export interface ProcessResult { code: number | null; cancelled: boolean; stdout: string; stderr: string }
export type Invoke = (engine: EngineIdentity, args: string[], cwd: string, env: NodeJS.ProcessEnv, directory: string) => Promise<ProcessResult>;
export interface NativeResult {
  outcome: Report['outcome'];
  completeness: Report['completeness'];
  category: Report['category'];
  code: string;
  executed?: number;
  passed?: number;
  failed?: number;
  turns?: number;
  durationMs?: number;
  tokens?: ReportTokens;
  nativeRunId?: string;
  groups?: Report['groups'];
}

export function nativeArguments(inputs: Inputs, cwd: string, directory: string, runId: string): string[][] {
  if (inputs.command === 'plan') throw new NativeError('vally-plan-not-supported');
  if (inputs.command === 'all' || inputs.command === 'report' || inputs.command === 'merge' ||
      (inputs.command === 'run' && inputs.experiments.length)) throw new NativeError('command-requires-action-orchestration');
  if (inputs.command === 'lint') {
    if (Object.keys(inputs.overrides).length) throw new NativeError('vally-lint-does-not-support-execution-overrides');
    return [['lint', `--eval-spec=${resolve(cwd)}`]];
  }
  if (inputs.suite && (inputs.evalPaths.length || inputs.tags.length)) throw new NativeError('vally-suite-cannot-combine-with-paths-or-tags');
  const args = ['eval', '--require-pass', '--output=jsonl', `--run-id=${runId}`, `--output-dir=${join(directory, 'artifacts')}`, `--work-dir=${cwd}`];
  if (inputs.suite) args.push(`--suite=${inputs.suite}`);
  for (const path of inputs.evalPaths) args.push(`--eval-spec=${resolve(cwd, path)}`);
  for (const tag of inputs.tags) args.push(`--tag=${tag}`);
  for (const [key, flag] of [['model', 'model'], ['runs', 'runs'], ['workers', 'workers'], ['maxRetries', 'max-retries']] as const) {
    if (inputs.overrides[key] !== undefined) args.push(`--${flag}=${inputs.overrides[key]}`);
  }
  if (inputs.overrides.timeout !== undefined) args.push(`--timeout=${inputs.overrides.timeout}s`);
  return [args];
}

export function nativeEnvironment(
  inputs: Inputs, source: NodeJS.ProcessEnv, home: string, reportToken: string, copilotToken = '', correlationId?: string,
): NodeJS.ProcessEnv {
  const env = inertEnvironment(source);
  env.HOME = home;
  Object.assign(env, callerTelemetryEnvironment(source, correlationId));
  if (inputs.command !== 'run') return env;
  const forbidden = /^(GITHUB_|GH_|ACTIONS_|RUNNER_|INPUT_|NODE_|NPM_|PNPM_|GIT_|LD_|DYLD_)|^(PATH|HOME|ENV|BASH_ENV|SHELLOPTS|BASHOPTS|COMSPEC|SYSTEMROOT|WINDIR|TMP|TEMP|TMPDIR|PYTHONPATH|PYTHONHOME|RUBYOPT|PERL5OPT|VALLY_TELEMETRY_CALLER|VALLY_TELEMETRY_CALLER_VERSION|VALLY_TELEMETRY_CALLER_HOST|VALLY_TELEMETRY_CALLER_SURFACE|VALLY_TELEMETRY_CORRELATION_ID|VALLY_TELEMETRY_OPTOUT|DO_NOT_TRACK|OTEL_SDK_DISABLED)$/;
  const reportingSecrets = [reportToken, source.GH_TOKEN, source.ACTIONS_RUNTIME_TOKEN].filter(Boolean);
  if (copilotToken) {
    if (inputs.credentialEnv.includes('COPILOT_GITHUB_TOKEN')) throw new NativeError('copilot-token-input-cannot-combine-with-credential-env');
    if (reportingSecrets.includes(copilotToken)) throw new NativeError('reporting-token-cannot-be-an-evaluator-credential');
    env.COPILOT_GITHUB_TOKEN = copilotToken;
  }
  for (const name of new Set(inputs.credentialEnv)) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(name) || forbidden.test(name)) throw new NativeError('protected-credential-environment-name');
    const value = source[name];
    if (value) {
      // Actions tokens can grant copilot-requests:write. Allow that explicit alias only;
      // keep GITHUB_TOKEN itself out of Vally's SDK user-token option and reject reporting-token reuse.
      if (reportingSecrets.includes(value) || (name !== 'COPILOT_GITHUB_TOKEN' && value === source.GITHUB_TOKEN)) {
        throw new NativeError('reporting-token-cannot-be-an-evaluator-credential');
      }
      env[name] = value;
    }
  }
  return env;
}

export const invokeVally: Invoke = async (engine, args, cwd, env, directory) => {
  const id = randomUUID();
  const stdout = join(directory, `${id}.stdout.log`);
  const stderr = join(directory, `${id}.stderr.log`);
  const out = await open(stdout, 'wx', 0o600);
  let err: Awaited<ReturnType<typeof open>> | undefined;
  try {
    err = await open(stderr, 'wx', 0o600);
    const errorFd = err.fd;
    return await new Promise<ProcessResult>((resolveResult, reject) => {
      const grouped = process.platform === 'linux';
      const child = spawn(process.execPath, [engine.entry, ...args], {
        cwd, env, shell: false, detached: grouped, stdio: ['ignore', out.fd, errorFd],
      });
      let cancelled = false;
      let timedOut = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const signalChild = (signal: NodeJS.Signals) => {
        if (child.pid === undefined) return;
        try {
          if (grouped) process.kill(-child.pid, signal);
          else child.kill(signal);
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) reject(error);
        }
      };
      const cancel = () => {
        cancelled = true;
        signalChild('SIGINT');
        killTimer ??= setTimeout(() => signalChild('SIGKILL'), 25_000);
      };
      process.once('SIGINT', cancel);
      process.once('SIGTERM', cancel);
      // Runs use the workflow's job timeout. Bound only version/lint/verdict control commands here.
      const timeout = args[0] === 'eval' || args[0] === 'experiment' ? undefined : setTimeout(() => {
        timedOut = true;
        signalChild('SIGKILL');
      }, args[0] === 'lint' || args[0] === 'verdict' ? 300_000 : 30_000);
      const cleanup = () => {
        process.off('SIGINT', cancel); process.off('SIGTERM', cancel);
        clearTimeout(timeout); clearTimeout(killTimer);
      };
      child.once('error', () => { cleanup(); reject(new NativeError('vally-process-start-failed', 'execution')); });
      child.once('close', (code) => {
        if (cancelled && grouped) signalChild('SIGKILL');
        cleanup();
        if (timedOut) reject(new NativeError('vally-control-command-timed-out', 'execution'));
        else resolveResult({ code, cancelled, stdout, stderr });
      });
    });
  } finally {
    await out.close();
    await err?.close();
  }
};

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new NativeError('invalid-native-count', 'evidence');
  return value;
}

function safeNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

interface BucketAccumulator {
  failures: Map<string, { stimulus: string; grader: string; trials: Set<number> }>;
  trials: number;
  stimuli: Set<string>;
  skipped: number;
  name?: string;
  turns: number;
  turnTrials: number;
  durationMs: number;
  durationTrials: number;
  totalTokens: number;
  tokenTrials: number;
  inputTokens: number;
  outputTokens: number;
  ioTokenTrials: number;
}

function emptyBucket(): BucketAccumulator {
  return {
    trials: 0, stimuli: new Set<string>(), skipped: 0, failures: new Map(),
    turns: 0, turnTrials: 0,
    durationMs: 0, durationTrials: 0,
    totalTokens: 0, tokenTrials: 0,
    inputTokens: 0, outputTokens: 0, ioTokenTrials: 0,
  };
}

// Native display names can contain expected answers. Only use pipeline-stamped identifiers.
export function graderIdentity(check: Record<string, unknown>) {
  const graderType = typeof check.graderType === 'string' && /^[\w.-]{1,128}$/.test(check.graderType)
    ? check.graderType : undefined;
  const configuredName = typeof check.configuredName === 'string' && /^[a-z0-9][a-z0-9-]{0,59}$/.test(check.configuredName)
    ? check.configuredName : undefined;
  return { graderType, configuredName };
}

function collectFailures(bucket: BucketAccumulator, stimulus: string, index: unknown, total: unknown, details: unknown[]) {
  // Vally omits the index on single runs.
  const ordinal = index === undefined && (total === undefined || total === 1) ? 0 : safeNonNegativeInteger(index);
  if (ordinal === undefined || ordinal >= Number.MAX_SAFE_INTEGER ||
      (total !== undefined && ordinal >= (safeNonNegativeInteger(total) ?? 0)) ||
      !stimulus.trim() || stimulus.length > 256 || /[\r\n]/.test(stimulus)) return;
  for (const [position, detail] of details.entries()) {
    const check = object(detail);
    if (check.passed !== false || check.mustPass === false || check.status === 'error') continue;
    const { graderType, configuredName } = graderIdentity(check);
    const grader = configuredName ?? `${graderType ?? 'grader'} (${position + 1})`;
    const id = JSON.stringify([stimulus, grader]);
    const failure = bucket.failures.get(id) ?? { stimulus, grader, trials: new Set<number>() };
    failure.trials.add(ordinal + 1);
    bucket.failures.set(id, failure);
  }
}

export function parseNativeEvidence(text: string, runId: string, exitCode: number | null): NativeResult {
  const rows: Record<string, unknown>[] = [];
  try {
    for (const line of text.split(/\r?\n/).filter((line) => line.trim())) rows.push(object(JSON.parse(line)));
  } catch {
    throw new NativeError('malformed-native-jsonl', 'evidence');
  }
  const summary = rows.at(-1);
  if (!summary || summary.type !== 'run-summary' || rows.filter((row) => row.type === 'run-summary').length !== 1) {
    throw new NativeError('native-run-summary-missing', 'evidence');
  }
  if (rows.some((row) => row.runId !== runId) || typeof summary.passed !== 'boolean' ||
      typeof summary.hadExecutionErrors !== 'boolean' ||
      (summary.hadGradingErrors !== undefined && typeof summary.hadGradingErrors !== 'boolean') ||
      !Array.isArray(summary.evals) || summary.evals.length > 1000) {
    throw new NativeError('native-evidence-identity-or-schema-mismatch', 'evidence');
  }
  const trials = rows.slice(0, -1);
  const itemIds = new Set<string>();
  const buckets = new Map<string, BucketAccumulator>();
  let executionErrors = summary.hadExecutionErrors || summary.hadGradingErrors === true;
  for (const trial of trials) {
    if (trial.type !== 'trial-result' || typeof trial.itemId !== 'string' || itemIds.has(trial.itemId) ||
        typeof trial.evalFilePath !== 'string' || typeof trial.variant !== 'string' || typeof trial.stimulus !== 'string' ||
        (trial.model !== undefined && typeof trial.model !== 'string') ||
        !['success', 'error', 'skipped'].includes(String(trial.status))) {
      throw new NativeError('invalid-native-trial', 'evidence');
    }
    itemIds.add(trial.itemId);
    const key = sha256(JSON.stringify([trial.evalFilePath, trial.variant, trial.model ?? '']));
    const bucket = buckets.get(key) ?? emptyBucket();
    if (trial.evalName !== undefined) {
      if (typeof trial.evalName !== 'string' || !trial.evalName || trial.evalName.length > 256 ||
          /[\r\n]/.test(trial.evalName) || (bucket.name !== undefined && bucket.name !== trial.evalName)) {
        throw new NativeError('inconsistent-native-eval-name', 'evidence');
      }
      bucket.name = trial.evalName;
    }
    if (trial.status === 'skipped') bucket.skipped++;
    else {
      bucket.trials++;
      bucket.stimuli.add(trial.stimulus);
      const trialDurationMs = safeNonNegativeInteger(trial.durationMs);
      if (trialDurationMs !== undefined) {
        bucket.durationMs += trialDurationMs;
        bucket.durationTrials++;
      }
      if (trial.status === 'error') executionErrors = true;
      if (trial.status === 'success' && (trial.gradeResult === undefined || trial.trajectory === null || trial.trajectory === undefined)) {
        throw new NativeError('native-trial-evidence-missing', 'evidence');
      }
      if (trial.status === 'success') {
        try {
          const trajectory = object(trial.trajectory);
          if (typeof trajectory.id !== 'string' || typeof trajectory.output !== 'string') throw new Error('Invalid native trajectory.');
          if (trajectory.metrics !== undefined && trajectory.metrics !== null &&
              typeof trajectory.metrics === 'object' && !Array.isArray(trajectory.metrics)) {
            const metrics = trajectory.metrics as Record<string, unknown>;
            const turnCount = safeNonNegativeInteger(metrics.turnCount);
            if (turnCount !== undefined) {
              bucket.turns += turnCount;
              bucket.turnTrials++;
            }
            if (metrics.tokenUsage !== undefined && metrics.tokenUsage !== null &&
                typeof metrics.tokenUsage === 'object' && !Array.isArray(metrics.tokenUsage)) {
              const usage = metrics.tokenUsage as Record<string, unknown>;
              const totalTokens = safeNonNegativeInteger(usage.totalTokens);
              const inputTokens = safeNonNegativeInteger(usage.inputTokens);
              const outputTokens = safeNonNegativeInteger(usage.outputTokens);
              if (totalTokens !== undefined) {
                bucket.totalTokens += totalTokens;
                bucket.tokenTrials++;
                if (inputTokens !== undefined && outputTokens !== undefined && inputTokens + outputTokens <= totalTokens) {
                  bucket.inputTokens += inputTokens;
                  bucket.outputTokens += outputTokens;
                  bucket.ioTokenTrials++;
                }
              }
            }
          }
          // Null is the native contract for an ungraded trial. Never invent a grader requirement.
          const pending: unknown[] = trial.gradeResult === null ? [] : [trial.gradeResult];
          while (pending.length) {
            const grade = object(pending.pop());
            if (typeof grade.passed !== 'boolean' || typeof grade.score !== 'number' || !Number.isFinite(grade.score) ||
                (grade.status !== undefined && grade.status !== 'success' && grade.status !== 'error') ||
                (grade.mustPass !== undefined && typeof grade.mustPass !== 'boolean')) throw new Error('Invalid native grade.');
            if (grade.status === 'error') executionErrors = true;
            if (grade.details !== undefined) {
              if (!Array.isArray(grade.details)) throw new Error('Invalid native grade details.');
              if (grade === trial.gradeResult && !grade.passed && grade.status !== 'error') {
                collectFailures(bucket, trial.stimulus, trial.trialIndex, trial.totalTrials, grade.details);
              }
              for (const detail of grade.details) pending.push(detail);
            }
          }
        } catch {
          throw new NativeError('native-trial-evidence-malformed', 'evidence');
        }
      }
    }
    buckets.set(key, bucket);
  }
  const seen = new Set<string>();
  const groups: NonNullable<Report['groups']> = [];
  let remaining = maxFailureRows;
  for (const raw of summary.evals) {
    let group: Record<string, unknown>;
    try { group = object(raw); } catch { throw new NativeError('invalid-native-eval-summary', 'evidence'); }
    if (typeof group.evalFilePath !== 'string' || typeof group.variant !== 'string' ||
        typeof group.passed !== 'boolean' ||
        (group.scoringApplied !== undefined && typeof group.scoringApplied !== 'boolean') ||
        (group.hadExecutionErrors !== undefined && typeof group.hadExecutionErrors !== 'boolean') ||
        (group.hadGradingErrors !== undefined && typeof group.hadGradingErrors !== 'boolean') ||
        (group.model !== undefined && typeof group.model !== 'string')) throw new NativeError('invalid-native-eval-summary', 'evidence');
    const scoringApplied = group.scoringApplied === true;
    if (scoringApplied && (typeof group.overallScore !== 'number' || !Number.isFinite(group.overallScore) ||
        group.overallScore < 0 || group.overallScore > 1 ||
        typeof group.threshold !== 'number' || !Number.isFinite(group.threshold) || group.threshold < 0 || group.threshold > 1)) {
      throw new NativeError('invalid-native-scoring-evidence', 'evidence');
    }
    const key = sha256(JSON.stringify([group.evalFilePath, group.variant, group.model ?? '']));
    if (seen.has(key)) throw new NativeError('duplicate-native-eval-summary', 'evidence');
    seen.add(key);
    const bucket = buckets.get(key) ?? emptyBucket();
    const stimuliRun = count(group.stimuliRun);
    const stimuliTotal = count(group.stimuliTotal);
    const skipped = count(group.stimuliSkipped ?? 0);
    if (stimuliRun !== bucket.stimuli.size || skipped !== bucket.skipped || stimuliRun + skipped > stimuliTotal) {
      throw new NativeError('inconsistent-native-counts', 'evidence');
    }
    if (group.error !== undefined || group.hadExecutionErrors === true || group.hadGradingErrors === true) executionErrors = true;
    const name = bucket.name ?? basename(group.evalFilePath);
    if (!name || name.length > 256 || /[\r\n]/.test(name)) throw new NativeError('invalid-native-eval-name', 'evidence');
    const model = typeof group.model === 'string' && group.model.length > 0 && group.model.length <= 128 && !/[\r\n]/.test(group.model)
      ? group.model
      : undefined;
    const groupTurns = bucket.trials > 0 && bucket.turnTrials === bucket.trials ? bucket.turns : undefined;
    const groupDurationMs = bucket.trials > 0 && bucket.durationTrials === bucket.trials ? bucket.durationMs : undefined;
    const groupTokens: ReportTokens | undefined = bucket.trials > 0 && bucket.tokenTrials === bucket.trials
      ? {
          ...(bucket.ioTokenTrials === bucket.trials
            ? { input: bucket.inputTokens, output: bucket.outputTokens }
            : {}),
          total: bucket.totalTokens,
        }
      : undefined;
    const failures = group.passed ? [] : [...bucket.failures.values()].sort((a, b) =>
      a.stimulus.localeCompare(b.stimulus) || a.grader.localeCompare(b.grader));
    const shown = failures.slice(0, remaining);
    remaining -= shown.length;
    groups.push({
      identity: key,
      ...(shown.length ? { failures: shown.map(({ stimulus, grader, trials }) => ({
        stimulus, grader, trials: [...trials].sort((a, b) => a - b).slice(0, maxFailureTrials),
        ...(trials.size > maxFailureTrials ? { omitted: trials.size - maxFailureTrials } : {}),
      })) } : {}),
      ...(failures.length > shown.length ? { omittedFailures: failures.length - shown.length } : {}),
      name,
      ...(model ? { model } : {}),
      passed: group.passed,
      trials: bucket.trials,
      stimuliRun,
      stimuliTotal,
      skipped,
      ...(bucket.trials > 0 && scoringApplied ? { overallScore: group.overallScore as number, threshold: group.threshold as number } : {}),
      ...(groupTurns !== undefined ? { turns: groupTurns } : {}),
      ...(groupDurationMs !== undefined ? { durationMs: groupDurationMs } : {}),
      ...(groupTokens !== undefined ? { tokens: groupTokens } : {}),
    });
  }
  if ([...buckets.keys()].some((key) => !seen.has(key)) || (summary.passed && groups.some((group) => !group.passed))) {
    throw new NativeError('inconsistent-native-verdict', 'evidence');
  }
  const executed = groups.reduce((total, group) => total + group.trials, 0);
  const executedGroups = groups.filter((group) => group.trials > 0);
  const turns = executedGroups.length > 0 && executedGroups.every((group) => group.turns !== undefined)
    ? executedGroups.reduce((total, group) => total + group.turns!, 0)
    : undefined;
  const durationMs = executedGroups.length > 0 && executedGroups.every((group) => group.durationMs !== undefined)
    ? executedGroups.reduce((total, group) => total + group.durationMs!, 0)
    : undefined;
  const tokens: ReportTokens | undefined = executedGroups.length > 0 && executedGroups.every((group) => group.tokens !== undefined)
    ? {
        ...(executedGroups.every((group) => group.tokens!.input !== undefined && group.tokens!.output !== undefined)
          ? {
              input: executedGroups.reduce((sum, group) => sum + group.tokens!.input!, 0),
              output: executedGroups.reduce((sum, group) => sum + group.tokens!.output!, 0),
            }
          : {}),
        total: executedGroups.reduce((sum, group) => sum + group.tokens!.total, 0),
      }
    : undefined;
  const base: Omit<NativeResult, 'outcome' | 'category' | 'code'> = {
    completeness: 'complete' as const,
    executed,
    nativeRunId: runId,
    groups,
    ...(turns !== undefined ? { turns } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
  };
  if (executionErrors) return { ...base, outcome: 'error', category: 'execution', code: 'native-execution-error' };
  // Never use text matching to reinterpret a nonzero native exit as an empty successful run.
  if (executed === 0 && exitCode === 0 && summary.passed) return { ...base, outcome: 'not-run', category: 'none', code: 'native-empty-selection' };
  if (!summary.passed) return {
    ...base, outcome: 'failed', category: 'none', code: 'native-verdict-failed',
    passed: groups.filter((group) => group.trials > 0 && group.passed).length,
    failed: groups.filter((group) => group.trials > 0 && !group.passed).length,
  };
  if (exitCode !== 0) return { ...base, outcome: 'error', category: 'execution', code: 'native-process-failed' };
  return { ...base, outcome: 'passed', category: 'none', code: 'native-verdict-passed', passed: groups.filter((group) => group.trials > 0).length, failed: 0 };
}

/** Confirms the executable is unchanged and reports the pinned version before any native work. */
export async function verifyEngine(
  engine: EngineIdentity, cwd: string, env: NodeJS.ProcessEnv, directory: string, invoke: Invoke = invokeVally,
): Promise<ProcessResult> {
  if (sha256(await readFile(engine.entry)) !== engine.sha256) throw new NativeError('engine-executable-changed', 'dependency');
  const versionEnv: NodeJS.ProcessEnv = { ...inertEnvironment(env), HOME: env.HOME };
  if (!isTelemetryOptedOut(env)) {
    for (const key of CALLER_TELEMETRY_KEYS) {
      if (env[key] !== undefined) versionEnv[key] = env[key];
    }
  }
  const version = await invoke(engine, ['--version'], cwd, versionEnv, directory);
  if (!version.cancelled && (version.code !== 0 || (await readFile(version.stdout, 'utf8')).trim() !== engine.version)) {
    throw new NativeError('native-version-mismatch', 'dependency');
  }
  return version;
}

export async function runNative(
  inputs: Inputs, engine: EngineIdentity, cwd: string, directory: string, env: NodeJS.ProcessEnv,
  invoke: Invoke = invokeVally,
): Promise<{ result: NativeResult; files: string[] }> {
  const runId = randomUUID();
  const commands = nativeArguments(inputs, cwd, directory, runId);
  const version = await verifyEngine(engine, cwd, env, directory, invoke);
  if (version.cancelled) return { result: { outcome: 'cancelled', completeness: 'partial', category: 'execution', code: 'native-cancelled' }, files: [version.stdout, version.stderr] };
  const files: string[] = [];
  let result: NativeResult = { outcome: 'validated', completeness: 'unknown', category: 'none', code: 'native-lint-validated', executed: 0 };
  for (const args of commands) {
    const child = await invoke(engine, args, cwd, env, directory);
    files.push(child.stdout, child.stderr);
    if (child.cancelled) return { result: { outcome: 'cancelled', completeness: 'partial', category: 'execution', code: 'native-cancelled' }, files };
    if (inputs.command === 'lint') {
      if (child.code !== 0) result = { outcome: 'error', completeness: 'unknown', category: 'configuration', code: 'native-lint-failed', executed: 0 };
    } else {
      try {
        if ((await stat(child.stdout)).size > 64 * 1024 * 1024) throw new NativeError('native-evidence-exceeds-64mb', 'evidence');
        result = parseNativeEvidence(await readFile(child.stdout, 'utf8'), runId, child.code);
      } catch (error) {
        if (!(error instanceof NativeError)) throw error;
        result = { outcome: 'error', completeness: 'partial', category: error.category, code: error.code, nativeRunId: runId };
      }
    }
  }
  return { result, files };
}
