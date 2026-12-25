import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { crc32, deflateRawSync } from 'node:zlib';
import { runAction } from '../src/action.js';
import { parseNativeEvidence, type NativeResult } from '../src/native.js';
import { renderReport, renderRunDiagnostics, structuredReport, type Report } from '../src/reporting.js';
import type { Inputs } from '../src/inputs.js';
import { reportArtifactName, shardArtifactName } from '../src/artifacts.js';
import { experimentRunId } from '../src/experiment.js';

const mocks = vi.hoisted(() => ({
  inputs: {} as Record<string, string>,
  inputReads: {} as Record<string, string>,
  setSecret: vi.fn(), setFailed: vi.fn(), info: vi.fn(), warning: vi.fn(), setOutput: vi.fn(),
  summaryRaw: vi.fn(), summaryWrite: vi.fn(async () => {}),
  upload: vi.fn<(name: string, files: string[], directory: string, options: { retentionDays: number }) => Promise<{ id: number; digest: string }>>(
    async () => ({ id: 123, digest: 'd'.repeat(64) })),
  download: vi.fn(), downloadReport: '', downloadReports: {} as Record<number, string>,
  post: vi.fn<typeof import('../src/reporter.js').postReport>(async () => 'created'),
  revision: 'a'.repeat(40),
  nativeEnv: vi.fn(), acquire: vi.fn(),
  result: {} as NativeResult,
  lintResult: {} as NativeResult, nativeCommands: vi.fn(),
  fetch: vi.fn<typeof fetch>(),
  prepare: vi.fn(async () => []), resolve: vi.fn(async () => []), experimentRun: vi.fn(), experimentMerge: vi.fn(),
}));
vi.mock('@actions/core', () => ({
  getInput: (key: string, options?: { trimWhitespace?: boolean }) => {
    const value = mocks.inputs[key] ?? '';
    const result = options?.trimWhitespace === false ? value : value.trim();
    mocks.inputReads[key] = result;
    return result;
  },
  info: mocks.info,
  setSecret: mocks.setSecret, setFailed: mocks.setFailed, warning: mocks.warning, setOutput: mocks.setOutput,
  summary: { addRaw: (value: string) => { mocks.summaryRaw(value); return { write: mocks.summaryWrite }; } },
}));
vi.mock('@actions/artifact', () => ({
  DefaultArtifactClient: class {
    uploadArtifact = mocks.upload;
    downloadArtifact = mocks.download;
  },
}));
vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFile: Object.assign(vi.fn(), {
    [Symbol.for('nodejs.util.promisify.custom')]: async () => ({ stdout: mocks.revision, stderr: '' }),
  }),
}));
vi.mock('../src/reporter.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/reporter.js')>(),
  postReport: mocks.post,
}));
vi.mock('../src/tooling.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/tooling.js')>(),
  resolveRelease: async () => ({ version: '0.19.0', integrity: 'synthetic' }),
  acquireEngine: async () => { mocks.acquire(); return { version: '0.19.0', sha256: 'a'.repeat(64), entry: 'synthetic', dependencySha256: 'b'.repeat(64), lockSha256: 'c'.repeat(64) }; },
}));
vi.mock('../src/native.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/native.js')>(),
  runNative: async (inputs: Inputs, _engine: unknown, _cwd: string, directory: string, env: NodeJS.ProcessEnv) => {
    mocks.nativeCommands(inputs);
    mocks.nativeEnv(env);
    const file = join(directory, 'native.stdout.log');
    await writeFile(file, 'synthetic native transcript');
    return { result: inputs.command === 'lint' ? mocks.lintResult : mocks.result, files: [file] };
  },
}));

vi.mock('../src/skill-versions.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/skill-versions.js')>(),
  prepareSkillVersions: mocks.prepare,
  resolveSkillVersions: mocks.resolve,
}));
vi.mock('../src/experiment.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/experiment.js')>(),
  runExperiments: async (...args: unknown[]) => {
    mocks.experimentRun(...args);
    const directory = args[3] as string;
    if (!(args[5] as { index: number } | undefined)) return { result: mocks.result, files: [] };
    const shard = join(directory, 'native-shard');
    await mkdir(join(shard, 'control'), { recursive: true });
    await writeFile(join(shard, 'shard-manifest.json'), '{}');
    await writeFile(join(shard, 'plan-snapshot.json'), JSON.stringify({
      diagnostics: [{ message: 'private-diagnostic' }],
      evals: [{ environment: { env: { KEY: 'private-env' } }, stimuli: [
        { name: 'query', graders: [{ type: 'check', config: { prompt: 'private-prompt' } }] },
      ] }],
    }));
    await writeFile(join(shard, 'control', 'results.jsonl'), JSON.stringify({
      status: 'error', error: 'private-tool', gradeResult: null, trajectory: null,
    }));
    await writeFile(join(shard, 'control', 'run-summary.jsonl'), JSON.stringify({
      variant: 'control', experiment: { name: 'smoke', settings: { prompt: 'private-nested' } },
      resolvedDefaults: { prompt: 'private-default' }, resolvedEnvironment: { setup: 'private-command' },
    }));
    await writeFile(join(shard, 'control', 'raw-transcript.jsonl'), 'private');
    return {
      result: { outcome: 'not-run', completeness: 'partial', category: 'none', code: 'native-experiment-shard-complete', executed: 2 },
      files: [], shard: { directory: shard, trials: 2 },
    };
  },
  mergeExperiment: async (...args: unknown[]) => { mocks.experimentMerge(...args); return { result: mocks.result, files: [] }; },
}));

function zipReport(text: string, entryName = 'report.json'): Buffer {
  const data = Buffer.from(text, 'utf8');
  const compressed = deflateRawSync(data);
  const name = Buffer.from(entryName, 'utf8');
  const sum = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(sum, 14);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  const centralOffset = local.length + name.length + compressed.length;
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(0x0314, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(sum, 16);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length + name.length, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([local, name, compressed, central, name, eocd]);
}

let root: string;
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const architecture = Object.getOwnPropertyDescriptor(process, 'arch')!;
beforeEach(async () => {
  vi.clearAllMocks();
  mocks.summaryWrite.mockResolvedValue(undefined);
  mocks.post.mockResolvedValue('created');
  mocks.upload.mockImplementation(async () => ({ id: 122 + mocks.upload.mock.calls.length, digest: 'd'.repeat(64) }));
  mocks.revision = 'a'.repeat(40);
  mocks.inputs = { command: 'run', 'working-directory': '.', suite: 'smoke' };
  mocks.inputReads = {};
  mocks.downloadReports = {};
  mocks.fetch.mockReset().mockImplementation(async () => Response.json({ artifacts: [] }));
  vi.stubGlobal('fetch', mocks.fetch);
  mocks.result = { outcome: 'failed', completeness: 'complete', category: 'none', code: 'native-verdict-failed', executed: 1, passed: 0, failed: 1 };
  mocks.lintResult = { outcome: 'validated', completeness: 'unknown', category: 'none', code: 'native-lint-validated', executed: 0 };
  root = await mkdtemp(join(tmpdir(), 'evals-action-control-'));
  await writeFile(join(root, 'event.json'), JSON.stringify({
    number: 3, pull_request: { head: { repo: { full_name: 'o/r', fork: false } }, base: { repo: { full_name: 'o/r' } } },
  }));
  Object.defineProperty(process, 'platform', { value: 'linux' });
  Object.defineProperty(process, 'arch', { value: 'x64' });
  for (const [name, value] of Object.entries({
    GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: join(root, 'event.json'),
    GITHUB_REPOSITORY: 'o/r', GITHUB_WORKSPACE: root, GITHUB_SHA: 'a'.repeat(40),
    RUNNER_TEMP: root, GITHUB_WORKFLOW_REF: 'o/r/.github/workflows/ci.yml@refs/pull/3/merge',
    GITHUB_WORKFLOW_SHA: 'b'.repeat(40), GITHUB_JOB: 'test', GITHUB_RUN_ID: '100',
    GITHUB_RUN_NUMBER: '10', GITHUB_RUN_ATTEMPT: '1',
  })) vi.stubEnv(name, value);
  mocks.download.mockImplementation(async (artifactId: number, options: { path: string; expectedHash: string; skipDecompress?: boolean }) => {
    await writeFile(join(options.path, 'artifact.zip'), zipReport(mocks.downloadReports[artifactId] ?? mocks.downloadReport));
    return { downloadPath: options.path, digestMismatch: false };
  });
});

function importedReport(overrides: Partial<Report> = {}): Report {
  return {
    schemaVersion: 2, reportId: 'evals', repository: 'o/r', workflowRunId: 100,
    workflowRunAttempt: 1, sourceJob: 'evaluate', selection: 'b'.repeat(64),
    command: 'run', outcome: 'passed', completeness: 'complete', revision: 'a'.repeat(40),
    category: 'none', code: 'native-verdict-passed', executed: 1, passed: 1, failed: 0,
    groups: [{ identity: 'c'.repeat(64), passed: true, trials: 1, stimuliRun: 1, stimuliTotal: 1, skipped: 0 }],
    ...overrides,
  };
}
function importedLint(revision = 'a'.repeat(40)): Report {
  const lint = importedReport({ reportId: 'evals-lint', command: 'lint', outcome: 'validated', executed: 0, revision });
  delete lint.passed;
  delete lint.failed;
  delete lint.groups;
  return lint;
}
function earlyErrorReport(overrides: Partial<Report> = {}): Report {
  const report = importedReport({
    revision: 'unknown', outcome: 'error', completeness: 'unknown',
    category: 'policy', code: 'checkout-revision-changed', ...overrides,
  });
  delete report.executed;
  delete report.passed;
  delete report.failed;
  delete report.groups;
  return report;
}
async function uploadedReports(): Promise<Report[]> {
  const directories = (await readdir(root)).filter((name) => name.startsWith('evals-report-'));
  return Promise.all(directories.map(async (directory) =>
    JSON.parse(await readFile(join(root, directory, 'report.json'), 'utf8')) as Report,
  ));
}
afterEach(async () => {
  Object.defineProperty(process, 'platform', platform);
  Object.defineProperty(process, 'arch', architecture);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

it('reports the native failed verdict without initializing GitHub reporting', async () => {
  mocks.inputs['github-token'] = 'automatic-but-unused';
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledTimes(1);
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('native-verdict-failed'));
  expect(mocks.setOutput).toHaveBeenCalledWith('outcome', 'failed');
  expect(mocks.setOutput).toHaveBeenCalledWith('artifact-id', 123);
  expect(mocks.setOutput).toHaveBeenCalledWith('artifact-digest', 'd'.repeat(64));
  expect(mocks.post).not.toHaveBeenCalled();
  expect(mocks.nativeEnv.mock.calls[0]?.[0]).not.toHaveProperty('COPILOT_GITHUB_TOKEN');
  const directory = (await readdir(root)).find((name) => name.startsWith('evals-report-'))!;
  const stored = await readFile(join(root, directory, 'report.json'), 'utf8');
  expect(stored).toContain('"schemaVersion": 2');
  expect(stored).toContain('"suite": "smoke"');
  expect(mocks.upload.mock.calls[0]?.[0]).toMatch(/^evals-report\.evals\.run\.1\.[A-Za-z0-9]{6}$/);
});

it('writes the uploaded run report body and evidence link to the job summary', async () => {
  await runAction();

  const [report] = await uploadedReports();
  expect(report).toBeDefined();
  expect(mocks.summaryRaw).toHaveBeenCalledWith(
    renderReport(report!, { runUrl: 'https://github.com/o/r/actions/runs/100', artifactId: 123 }) +
      renderRunDiagnostics(report!),
  );
});

it.each(['run', 'merge'])('keeps private trial content out of %s and report with transcripts disabled', async (command) => {
  if (command === 'merge') {
    mocks.inputs = { command, 'working-directory': '.', experiments: 'a.experiment.yaml', 'github-token': 'automatic' };
    mocks.fetch.mockImplementation(async () => Response.json({ artifacts: [{
      id: 11, name: shardArtifactName('evals', 1, 1, 1, 'ABC123'),
      digest: `sha256:${'1'.repeat(64)}`, expired: false, workflow_run: { id: 100 },
    }] }));
    mocks.download.mockImplementationOnce(async (_id: number, options: { path: string }) => {
      const bundle = JSON.stringify({ schemaVersion: 1, files: { 'plan-snapshot.json': '{}' } });
      await writeFile(join(options.path, 'shard.zip'), zipReport(bundle, 'shard.json'));
      return { downloadPath: options.path, digestMismatch: false };
    });
  }
  mocks.inputs['upload-transcripts'] = 'false';
  const trial = {
    type: 'trial-result', runId: 'id', evalName: 'search', evalFilePath: 'search.yaml', model: 'small',
    variant: 'default', stimulus: 'query | @team', status: 'success',
    trajectory: { id: 't', output: 'private-model', events: [{ content: 'private-prompt' }, { result: 'private-tool' }] },
    gradeResult: { passed: false, score: 0, details: [
      { configuredName: 'format', graderType: 'check', passed: false, score: 1, evidence: 'private-evidence' },
      { configuredName: 'low', passed: true, score: 0 },
      { configuredName: 'optional', passed: false, mustPass: false, score: 0 },
      { name: 'private-generated', label: 'private-label', graderType: 'check', passed: false, score: 0,
        metadata: { reasonCode: 'private-reason' } },
    ] },
  };
  const summary = { type: 'run-summary', runId: 'id', passed: false, hadExecutionErrors: false,
    evals: [{ evalFilePath: 'search.yaml', variant: 'default', model: 'small', passed: false,
      scoringApplied: true, threshold: 0.8, overallScore: 0.6, stimuliRun: 1, stimuliTotal: 1 }] };
  mocks.result = parseNativeEvidence([
    { ...trial, itemId: 'b', trialIndex: 1 },
    { ...trial, itemId: 'a', trialIndex: 0, gradeResult: { ...trial.gradeResult,
      details: [...trial.gradeResult.details, { configuredName: 'match', graderType: 'check', passed: false, score: 0 }] } }, summary,
  ].map(row => JSON.stringify(row)).join('\n'), 'id', 1);
  await runAction();
  expect(mocks.experimentMerge).toHaveBeenCalledTimes(command === 'merge' ? 1 : 0);
  const [run] = await uploadedReports();
  expect(run!.groups![0]).toMatchObject({ passed: false, threshold: 0.8, overallScore: 0.6 });
  expect(run!.groups![0]!.failures).toContainEqual({ stimulus: 'query | @team', grader: 'check (4)', trials: [1, 2] });
  expect(JSON.stringify(run)).not.toMatch(/private|optional|"low"|trajectory|"evidence"/);
  expect(mocks.upload).toHaveBeenCalledTimes(1);
  discovery({ 123: run! });
  await runAction();
  const posted = mocks.post.mock.calls[0]![2];
  expect(posted.outcome).toBe('failed');
  for (const sink of [mocks.info, mocks.warning, mocks.setFailed, mocks.setOutput, mocks.post]) {
    expect(JSON.stringify(sink.mock.calls)).not.toContain('private-');
  }
  expect(mocks.summaryRaw).toHaveBeenCalledTimes(2);
  for (const body of [...mocks.summaryRaw.mock.calls.map(([text]) => text), renderReport(posted, { runUrl: 'run' })]) {
    expect(body).toContain('search (small) / query \\| &#64;team');
    expect(body).toContain('format: trials 1, 2');
    expect(body).not.toContain('private-');
    expect(body).toContain('match: trial 1\n');
  }
});

it('writes the combined all-mode report and both artifact links to the job summary', async () => {
  mocks.inputs.command = 'all';
  mocks.inputs['github-token'] = 'automatic-token';

  await runAction();

  const reports = await uploadedReports();
  const lint = reports.find((item) => item.command === 'lint');
  const evaluation = reports.find((item) => item.command === 'run');
  expect(lint).toBeDefined();
  expect(evaluation).toBeDefined();
  expect(mocks.summaryRaw).toHaveBeenCalledWith(
    renderReport(evaluation!, {
      runUrl: 'https://github.com/o/r/actions/runs/100', artifactId: 124,
      companion: { report: lint!, artifactId: 123 },
    }) + renderRunDiagnostics(evaluation!),
  );
});

function discovery(reports: Record<number, Report>): void {
  mocks.downloadReports = Object.fromEntries(Object.entries(reports).map(([id, report]) => [id, structuredReport(report)]));
  mocks.fetch.mockImplementation(async () => Response.json({
    artifacts: Object.entries(reports).map(([id, report]) => ({
      id: Number(id), name: reportArtifactName(report.reportId, report.command, report.workflowRunAttempt, 'ABC123'),
      digest: `sha256:${'d'.repeat(64)}`, expired: false, workflow_run: { id: report.workflowRunId },
    })),
  }));
  mocks.inputs = { command: 'report', 'github-token': 'automatic-token' };
}

it('automatically discovers shared-identity lint and run evidence and posts once without executing Vally', async () => {
  discovery({ 123: importedReport(), 124: { ...importedLint(), reportId: 'evals' } });
  await runAction();
  expect(mocks.setFailed).not.toHaveBeenCalled();
  expect(mocks.post).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ reportId: 'evals' }),
    expect.objectContaining({ command: 'run', outcome: 'passed' }), 123,
    { artifactId: 124, report: expect.objectContaining({ command: 'lint', reportId: 'evals', outcome: 'validated' }) });
  expect(mocks.fetch).toHaveBeenCalledWith(
    'https://api.github.com/repos/o/r/actions/runs/100/artifacts?per_page=100&page=1',
    expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer automatic-token' }) }),
  );
  expect(mocks.download).toHaveBeenCalledTimes(2);
  expect(mocks.download).toHaveBeenCalledWith(123, expect.objectContaining({ expectedHash: `sha256:${'d'.repeat(64)}` }));
  expect(mocks.acquire).not.toHaveBeenCalled();
  expect(mocks.nativeCommands).not.toHaveBeenCalled();
  expect(mocks.upload).not.toHaveBeenCalled();
});

it.each(['validated', 'error'] as const)('reports available lint %s when no run artifact exists', async (outcome) => {
  discovery({ 124: { ...importedLint(), reportId: 'evals', outcome } });
  await runAction();
  expect(mocks.setFailed).not.toHaveBeenCalled();
  expect(mocks.post).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.anything(),
    expect.objectContaining({ command: 'lint', outcome }), 124, undefined);
  expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('not an evaluation pass'));
  expect(mocks.setOutput).toHaveBeenCalledWith('outcome', outcome);
});

it('supports run-only evidence, custom shared identities, and comment-token overrides', async () => {
  discovery({ 123: importedReport({ reportId: 'smoke', outcome: 'error' }) });
  mocks.inputs['report-id'] = 'smoke';
  mocks.inputs['report-token'] = 'comment-bot-token';
  await runAction();
  expect(mocks.setFailed).not.toHaveBeenCalled();
  expect(mocks.setSecret).toHaveBeenCalledWith('comment-bot-token');
  expect(mocks.post).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ reportId: 'smoke' }),
    expect.objectContaining({ reportId: 'smoke', outcome: 'error' }), 123, undefined);
  expect(mocks.fetch.mock.calls[0]?.[1]?.headers).toHaveProperty('Authorization', 'Bearer automatic-token');
});

it('uses an explicit lint override alongside an automatically discovered run or as lint-only evidence', async () => {
  discovery({ 123: importedReport(), 124: { ...importedLint(), reportId: 'evals' } });
  mocks.inputs['lint-artifact-id'] = '125';
  mocks.inputs['lint-artifact-digest'] = 'e'.repeat(64);
  mocks.downloadReports[125] = structuredReport({ ...importedLint(), reportId: 'evals' });
  await runAction();
  expect(mocks.setFailed).not.toHaveBeenCalled();
  expect(mocks.download).not.toHaveBeenCalledWith(124, expect.anything());
  expect(mocks.download).toHaveBeenCalledWith(125, expect.objectContaining({ expectedHash: `sha256:${'e'.repeat(64)}` }));
  expect(mocks.post.mock.calls[0]?.[4]).toHaveProperty('artifactId', 125);
  mocks.fetch.mockResolvedValue(Response.json({ artifacts: [] }));
  mocks.post.mockClear();
  await runAction();
  expect(mocks.post).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.anything(),
    expect.objectContaining({ command: 'lint' }), 125, undefined);
});

it('rejects a lint override pointing at the discovered run instead of silently ignoring it', async () => {
  discovery({ 123: importedReport() });
  mocks.inputs['lint-artifact-id'] = '123';
  mocks.inputs['lint-artifact-digest'] = 'd'.repeat(64);
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('source-artifact-command-mismatch'));
  expect(mocks.post).not.toHaveBeenCalled();
});

it('uses the report token for discovery when the automatic token is absent', async () => {
  discovery({ 123: importedReport() });
  delete mocks.inputs['github-token'];
  mocks.inputs['report-token'] = 'report-only-token';
  await runAction();
  expect(mocks.setFailed).not.toHaveBeenCalled();
  expect(mocks.fetch.mock.calls[0]?.[1]?.headers).toHaveProperty('Authorization', 'Bearer report-only-token');
});

it('uses explicit shared-identity artifact pairs without discovery', async () => {
  discovery({ 123: importedReport(), 124: { ...importedLint(), reportId: 'evals' } });
  mocks.inputs['source-artifact-id'] = '123';
  mocks.inputs['source-artifact-digest'] = 'd'.repeat(64);
  mocks.inputs['lint-artifact-id'] = '124';
  mocks.inputs['lint-artifact-digest'] = 'd'.repeat(64);
  await runAction();
  expect(mocks.setFailed).not.toHaveBeenCalled();
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(mocks.post.mock.calls[0]?.[4]).toHaveProperty('report.reportId', 'evals');
});

it('fails missing current-attempt evidence and discovery permission errors without posting or uploading', async () => {
  discovery({ 123: importedReport({ workflowRunAttempt: 2 }) });
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('report-artifacts-not-found'));
  mocks.fetch.mockResolvedValue(new Response(null, { status: 403 }));
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('github-http-403'));
  expect(mocks.post).not.toHaveBeenCalled();
  expect(mocks.upload).not.toHaveBeenCalled();
  expect(mocks.download).not.toHaveBeenCalled();
});

it.each([
  { workflowRunAttempt: 2 }, { workflowRunId: 101 },
  { repository: 'o/other' }, { reportId: 'other' }, { revision: 'b'.repeat(40) },
])('verifies discovered report contents against current identity %j', async (overrides) => {
  discovery({ 123: importedReport() });
  mocks.downloadReports[123] = structuredReport(importedReport(overrides));
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalled();
  expect(mocks.post).not.toHaveBeenCalled();
});

it('verifies discovered command labels and archive digests before posting', async () => {
  discovery({ 123: importedReport() });
  mocks.downloadReports[123] = structuredReport({ ...importedLint(), reportId: 'evals' });
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('source-artifact-command-mismatch'));
  mocks.download.mockResolvedValue({ downloadPath: root, digestMismatch: true });
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('source-artifact-digest-mismatch'));
  expect(mocks.post).not.toHaveBeenCalled();
});

it('downloads and posts a digest-bound report without acquiring or executing Vally', async () => {
  mocks.downloadReport = structuredReport(importedReport());
  mocks.inputs = {
    command: 'report', 'source-artifact-id': '123',
    'source-artifact-digest': 'd'.repeat(64),
    'report-token': 'synthetic-report-token',
  };
  await runAction();
  expect(mocks.setSecret).toHaveBeenCalledWith('synthetic-report-token');
  expect(mocks.post).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    repository: 'o/r', reportId: 'evals', selection: 'b'.repeat(64), runId: 100,
  }), expect.objectContaining({ outcome: 'passed' }), 123, undefined);
  expect(mocks.acquire).not.toHaveBeenCalled();
  expect(mocks.nativeEnv).not.toHaveBeenCalled();
  expect(mocks.upload).not.toHaveBeenCalled();
  expect(mocks.download).toHaveBeenCalledWith(123, expect.objectContaining({
    expectedHash: `sha256:${'d'.repeat(64)}`,
  }));
  expect(mocks.setOutput).toHaveBeenCalledWith('outcome', 'passed');
  expect(mocks.fetch).not.toHaveBeenCalled();
});

it.each(['push', 'workflow_dispatch'] as const)('publishes verified report evidence to the summary on %s without PR APIs', async (eventName) => {
  discovery({ 123: importedReport() });
  vi.stubEnv('GITHUB_EVENT_NAME', eventName);
  await writeFile(join(root, 'event.json'), '{}');

  await runAction();

  expect(mocks.setFailed).not.toHaveBeenCalled();
  expect(mocks.setOutput).toHaveBeenCalledWith('outcome', 'passed');
  expect(mocks.post).not.toHaveBeenCalled();
  expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith(
    'https://api.github.com/repos/o/r/actions/runs/100/artifacts?per_page=100&page=1',
    expect.anything(),
  );
  expect(mocks.download).toHaveBeenCalledWith(123, expect.objectContaining({
    expectedHash: `sha256:${'d'.repeat(64)}`,
  }));
  const report = importedReport();
  expect(mocks.summaryRaw).toHaveBeenCalledWith(
    renderReport(report, { runUrl: 'https://github.com/o/r/actions/runs/100', artifactId: 123 }) +
      renderRunDiagnostics(report),
  );
});

it.each(['pull_request', 'push', 'workflow_dispatch'] as const)(
  'rejects failed lint companion evidence before publishing outputs on %s',
  async (eventName) => {
    discovery({
      123: importedReport(),
      124: { ...importedLint(), outcome: 'error', code: 'native-lint-failed' },
    });
    vi.stubEnv('GITHUB_EVENT_NAME', eventName);
    if (eventName !== 'pull_request') await writeFile(join(root, 'event.json'), '{}');

    await runAction();

    expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('inconsistent-report-evidence'));
    expect(mocks.setOutput).toHaveBeenCalledWith('outcome', 'error');
    expect(mocks.setOutput).not.toHaveBeenCalledWith('outcome', 'passed');
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.summaryRaw).toHaveBeenCalledWith(expect.stringContaining('# Evals: error'));
  },
);

it('validates both separate-job artifacts before updating one comment', async () => {
  mocks.downloadReports = {
    123: structuredReport(importedReport({ reportId: 'evals-run', suite: 'smoke' })),
    124: structuredReport(importedLint()),
  };
  mocks.inputs = {
    command: 'report', 'report-id': 'evals-run',
    'source-artifact-id': '123', 'source-artifact-digest': 'd'.repeat(64),
    'lint-artifact-id': '124', 'lint-artifact-digest': 'e'.repeat(64),
    'report-token': 'synthetic-report-token',
  };
  await runAction();
  expect(mocks.download).toHaveBeenCalledTimes(2);
  expect(mocks.post).toHaveBeenCalledTimes(1);
  expect(mocks.post).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    reportId: 'evals',
  }), expect.objectContaining({ reportId: 'evals-run', suite: 'smoke' }), 123, {
    artifactId: 124, report: expect.objectContaining({ reportId: 'evals-lint', outcome: 'validated' }),
  });
  const report = importedReport({ reportId: 'evals-run', suite: 'smoke' });
  const lint = importedLint();
  expect(mocks.summaryRaw).toHaveBeenCalledWith(
    renderReport(report, {
      runUrl: 'https://github.com/o/r/actions/runs/100', artifactId: 123,
      companion: { report: lint, artifactId: 124 },
    }) + renderRunDiagnostics(report),
  );
  expect(mocks.setFailed).not.toHaveBeenCalled();
  mocks.post.mockClear();
  mocks.downloadReports[124] = structuredReport(importedLint('f'.repeat(40)));
  await runAction();
  expect(mocks.post).not.toHaveBeenCalled();
  expect(mocks.setFailed).toHaveBeenCalled();
});

it('warns for stale report attempts without changing the imported verdict', async () => {
  mocks.downloadReport = structuredReport(importedReport());
  mocks.inputs = {
    command: 'report', 'source-artifact-id': '123',
    'source-artifact-digest': 'd'.repeat(64),
    'report-token': 'synthetic-report-token',
  };
  mocks.post.mockResolvedValue('stale');
  await runAction();
  expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('newer run'));
  expect(mocks.setFailed).not.toHaveBeenCalled();
  expect(mocks.upload).not.toHaveBeenCalled();
  expect(mocks.summaryRaw).toHaveBeenCalledTimes(1);
});

it.each(['pull_request', 'push'] as const)('summarizes an artifact digest mismatch on %s without writing a comment', async (eventName) => {
  mocks.downloadReport = structuredReport(importedReport());
  mocks.inputs = {
    command: 'report', 'source-artifact-id': '123',
    'source-artifact-digest': 'd'.repeat(64),
    'report-token': 'synthetic-report-token',
  };
  vi.stubEnv('GITHUB_EVENT_NAME', eventName);
  if (eventName === 'push') await writeFile(join(root, 'event.json'), '{}');
  mocks.download.mockResolvedValue({ downloadPath: root, digestMismatch: true });

  await runAction();

  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('source-artifact-digest-mismatch'));
  expect(mocks.summaryRaw).toHaveBeenCalledWith(expect.stringContaining('# Evals: error'));
  expect(mocks.summaryRaw).toHaveBeenCalledWith(expect.stringContaining('source-artifact-digest-mismatch'));
  expect(mocks.post).not.toHaveBeenCalled();
  expect(mocks.acquire).not.toHaveBeenCalled();
  expect(mocks.upload).not.toHaveBeenCalled();
});

it('does not upload replacement evidence when report inputs are invalid', async () => {
  mocks.inputs = {
    command: 'report', 'source-artifact-id': '123',
    'source-artifact-digest': 'invalid',
    'report-token': 'synthetic-report-token',
  };
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('invalid-input-or-context'));
  expect(mocks.download).not.toHaveBeenCalled();
  expect(mocks.upload).not.toHaveBeenCalled();
  expect(mocks.post).not.toHaveBeenCalled();
});

it('does not initialize a reporting client for forks or invalid checkouts', async () => {
  await writeFile(join(root, 'event.json'), JSON.stringify({
    pull_request: { head: { repo: { full_name: 'other/r', fork: true } }, base: { repo: { full_name: 'o/r' } } },
  }));
  await runAction();
  expect(mocks.setFailed).not.toHaveBeenCalled();
  expect(mocks.setOutput).toHaveBeenCalledWith('outcome', 'not-run');
  expect(mocks.setOutput).toHaveBeenCalledWith('executed', 0);
  expect(mocks.setOutput).toHaveBeenCalledWith('artifact-id', 123);
  expect(mocks.post).not.toHaveBeenCalled();
});

it('rejects invalid checkout identity and report-token on execution commands', async () => {
  mocks.revision = 'not-a-commit';
  await runAction();
  expect(mocks.post).not.toHaveBeenCalled();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('invalid-input-or-context'));
  mocks.revision = 'a'.repeat(40);
  mocks.inputs['report-token'] = 'report';
  await runAction();
  expect(mocks.post).not.toHaveBeenCalled();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('report-token-only-valid-for-all-or-report'));
  expect(mocks.post).not.toHaveBeenCalled();
});

it('preserves literal path whitespace at the Core input boundary', async () => {
  mocks.inputs = {
    command: 'report', 'working-directory': ' project ', 'eval-paths': ' first eval.yml\nlast eval.yml ',
  };

  await runAction();

  expect(mocks.inputReads['working-directory']).toBe(' project ');
  expect(mocks.inputReads['eval-paths']).toBe(' first eval.yml\nlast eval.yml ');
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('report-command-does-not-accept-execution-inputs'));
});

const workflow = '.github/workflows/ci.yml', head = 'd'.repeat(40), base = 'e'.repeat(40), merge = 'c'.repeat(40);
const source = {
  workflow, runId: 456, attempt: 2, head, pullNumber: 3, baseRef: 'main', base,
  trustedWorkflowSha: 'b'.repeat(40),
};
const testMerge = (parents: string[], change: Record<string, unknown> = {}) => Response.json({
  sha: merge, parents: parents.map((sha) => ({ sha })), message: `Merge ${head} into ${base}`,
  committer: { name: 'GitHub', email: 'noreply@github.com' }, verification: { verified: true, reason: 'valid' },
  ...change,
});
async function workflowRun(change: Record<string, unknown> = {}, changePull: Record<string, unknown> = {},
  mergeParents = [base, head], event = 'pull_request', headBranch = 'candidate', sourceWorkflow = workflow,
  sourceBase = base, baseTip = base, pendingMergeability = 0, reportOnly = mocks.inputs.command === 'report',
  changeMerge: Record<string, unknown> = {}, pushWorkflow = 'on:\n  push:\n    branches: [main]\n') {
  vi.stubEnv('GITHUB_EVENT_NAME', 'workflow_run');
  vi.stubEnv('GITHUB_SHA', source.trustedWorkflowSha);
  vi.stubEnv('GITHUB_WORKFLOW_REF', 'o/r/.github/workflows/evaluate.yml@refs/heads/main');
  mocks.inputs['github-token'] = 'test-token';
  mocks.inputs['source-workflow'] = sourceWorkflow;
  const repository = { full_name: 'o/r', default_branch: 'main' };
  const run = { id: 456, run_attempt: 2, head_sha: head, workflow_id: 17, path: sourceWorkflow, head_branch: headBranch,
    event, status: 'completed', conclusion: 'success', repository, head_repository: repository,
    pull_requests: [{ number: 3, head: { sha: head, ref: 'candidate' }, base: { sha: sourceBase, ref: 'main' } }] };
  await writeFile(join(root, 'event.json'), JSON.stringify({ action: 'completed', repository, workflow_run: run }));
  const pull = { number: 3, state: 'open', mergeable: true, merge_commit_sha: merge,
    head: { repo: repository, sha: head, ref: 'candidate' },
    base: { repo: repository, sha: sourceBase, ref: 'main' }, ...changePull };
  mocks.fetch.mockResolvedValueOnce(Response.json({ ...run, ...change }));
  if (event === 'push') {
    mocks.fetch.mockResolvedValueOnce(Response.json({
      encoding: 'base64', content: Buffer.from(pushWorkflow).toString('base64'),
    }));
  }
  if (reportOnly) {
    if (mocks.inputs['source-artifact-id'] === undefined) {
      const artifacts = Object.entries(mocks.downloadReports).map(([artifactId, text]) => {
        const report = JSON.parse(text) as Report;
        return {
          id: Number(artifactId),
          name: reportArtifactName(report.reportId, report.command as 'run' | 'lint', report.workflowRunAttempt, 'ABC123'),
          digest: `sha256:${'d'.repeat(64)}`,
          expired: false,
          workflow_run: { id: report.workflowRunId },
        };
      });
      mocks.fetch.mockResolvedValueOnce(Response.json({ artifacts }));
    }
    mocks.fetch.mockResolvedValueOnce(testMerge(mergeParents, changeMerge));
  } else {
    for (let pending = 0; pending < pendingMergeability; pending++) {
      mocks.fetch.mockResolvedValueOnce(Response.json({ ...pull, mergeable: null }));
    }
    mocks.fetch.mockResolvedValueOnce(Response.json(pull))
      .mockResolvedValueOnce(Response.json({ name: 'main', commit: { sha: baseTip } }));
    if (sourceBase !== baseTip) mocks.fetch.mockResolvedValueOnce(Response.json({ status: 'ahead' }));
    mocks.fetch.mockResolvedValueOnce(testMerge(mergeParents, changeMerge));
  }
  mocks.revision = merge;
  return { run, pull };
}
function explicitReport(report = importedReport({ revision: merge, source })): void {
  mocks.downloadReport = structuredReport(report);
  mocks.inputs.command = 'report';
  mocks.inputs.suite = '';
  mocks.inputs['working-directory'] = '';
  mocks.inputs['source-artifact-id'] = '123';
  mocks.inputs['source-artifact-digest'] = 'd'.repeat(64);
  mocks.inputs['report-token'] = 'test-report-token';
}

it('executes the verified PR merge checkout and records both workflow and source identities', async () => {
  await workflowRun();
  await runAction();
  expect(mocks.nativeCommands).toHaveBeenCalledOnce();
  expect((await uploadedReports())[0]).toMatchObject({ revision: merge, source });
  expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([
    'https://api.github.com/repos/o/r/actions/runs/456', 'https://api.github.com/repos/o/r/pulls/3',
    'https://api.github.com/repos/o/r/branches/main',
    `https://api.github.com/repos/o/r/git/commits/${merge}` ]);
  expect(mocks.summaryRaw).toHaveBeenCalledWith(expect.stringContaining(source.trustedWorkflowSha));
  expect(mocks.post).not.toHaveBeenCalled();
});

it.each(['main', 'topic'])('admits a push source only on the default branch (%s)', async (branch) => {
  await workflowRun({}, {}, [], 'push', branch);
  mocks.revision = head;
  await runAction();
  expect(mocks.nativeCommands.mock.calls.length).toBe(branch === 'main' ? 1 : 0);
  expect(mocks.fetch).toHaveBeenCalledTimes(branch === 'main' ? 2 : 1);
});

it.each([
  ['unfiltered shorthand', 'on: push', false],
  ['unfiltered list', 'on: [push, pull_request]', false],
  ['unfiltered mapping', 'on:\n  push:', false],
  ['empty branch filter', 'on:\n  push:\n    branches: []', false],
  ['tag-only filter', 'on:\n  push:\n    tags: [main]', false],
  ['branch and tag filters', 'on:\n  push:\n    branches: [main]\n    tags: [main]', false],
  ['branch and ignored-tag filters', 'on:\n  push:\n    branches: [main]\n    tags-ignore: [ignored]', false],
  ['ignored-branch filter', 'on:\n  push:\n    branches-ignore: [ignored]', true],
  ['aliased branch filter', 'on:\n  pull_request:\n    branches: &branches [main]\n  push:\n    branches: *branches', true],
] as const)('authenticates branch-only push provenance with %s', async (_label, text, allowed) => {
  await workflowRun({}, {}, [], 'push', 'main', workflow, base, base, 0, false, {}, text);
  mocks.revision = head;

  await runAction();

  expect(mocks.nativeCommands).toHaveBeenCalledTimes(allowed ? 1 : 0);
  expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([
    'https://api.github.com/repos/o/r/actions/runs/456',
    `https://api.github.com/repos/o/r/contents/${workflow}?ref=${head}`,
  ]);
  if (!allowed) {
    expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('workflow-run-source-mismatch'));
    expect(mocks.acquire).not.toHaveBeenCalled();
  }
});

it.each(([
  ['matching artifact', head, false, 'on:\n  push:\n    branches: [main]', true],
  ['different revision', merge, false, 'on:\n  push:\n    branches: [main]', false],
  ['PR-shaped source', head, true, 'on:\n  push:\n    branches: [main]', false],
  ['tag-capable workflow', head, false, 'on:\n  push:\n    branches: [main]\n    tags: [main]', false],
  ['unfiltered workflow', head, false, 'on: push', false],
] as const).flatMap(([label, revision, pullSource, text, allowed]) =>
  ['discovered', 'explicit'].map((artifact) => ({ label, revision, pullSource, text, allowed, artifact })),
))('reports a push from a $artifact artifact: $label', async ({ revision, pullSource, text, allowed, artifact }) => {
  const pushSource = { workflow, runId: 456, attempt: 2, head, trustedWorkflowSha: source.trustedWorkflowSha };
  const report = importedReport({ revision, source: pullSource ? source : pushSource });
  if (artifact === 'discovered') discovery({ 123: report });
  else explicitReport(report);
  await workflowRun({}, {}, [], 'push', 'main', workflow, base, base, 0, true, {}, text);

  await runAction();

  expect(mocks.setOutput).toHaveBeenCalledWith('outcome', allowed ? 'passed' : 'error');
  if (allowed) expect(mocks.setFailed).not.toHaveBeenCalled();
  else expect(mocks.setFailed).toHaveBeenCalledOnce();
  const readsArtifact = text === 'on:\n  push:\n    branches: [main]';
  expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([
    'https://api.github.com/repos/o/r/actions/runs/456/attempts/2',
    `https://api.github.com/repos/o/r/contents/${workflow}?ref=${head}`,
    ...(readsArtifact && artifact === 'discovered'
      ? ['https://api.github.com/repos/o/r/actions/runs/100/artifacts?per_page=100&page=1'] : []),
  ]);
  expect(mocks.download).toHaveBeenCalledTimes(readsArtifact ? 1 : 0);
  expect(mocks.acquire).not.toHaveBeenCalled();
  expect(mocks.nativeCommands).not.toHaveBeenCalled();
  expect(mocks.post).not.toHaveBeenCalled();
});

it('waits once for GitHub PR mergeability to finish', async () => {
  await workflowRun({}, {}, [base, head], 'pull_request', 'candidate', workflow, base, base, 1);
  await runAction();
  expect(mocks.nativeCommands).toHaveBeenCalledOnce();
  expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([
    'https://api.github.com/repos/o/r/actions/runs/456', 'https://api.github.com/repos/o/r/pulls/3',
    'https://api.github.com/repos/o/r/pulls/3', 'https://api.github.com/repos/o/r/branches/main',
    `https://api.github.com/repos/o/r/git/commits/${merge}` ]);
});

it('fails closed when GitHub PR mergeability remains pending after bounded retries', async () => {
  await workflowRun({}, {}, [base, head], 'pull_request', 'candidate', workflow, base, base, 6);
  await runAction();
  expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([
    'https://api.github.com/repos/o/r/actions/runs/456',
    ...Array(6).fill('https://api.github.com/repos/o/r/pulls/3'),
  ]);
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('workflow-run-mergeability-pending'));
  expect(mocks.acquire).not.toHaveBeenCalled();
  expect(mocks.nativeCommands).not.toHaveBeenCalled();
  expect((await uploadedReports())[0]).toMatchObject({ revision: 'unknown', outcome: 'error' });
}, 10_000);

it('accepts a source base SHA that differs from the current target branch tip', async () => {
  const mergeBase = 'f'.repeat(40);
  await workflowRun({}, {}, [base, head], 'pull_request', 'candidate', workflow, mergeBase, base);
  await runAction();
  expect(mocks.nativeCommands).toHaveBeenCalledOnce();
  expect((await uploadedReports())[0]?.source).toMatchObject({ baseRef: 'main', base });
});

it.each([['ahead', true], ['behind', false], ['diverged', false]] as const)(
  'checks target ancestry against the trigger snapshot before execution (%s)', async (status, allowed) => {
    const snapshotBase = 'f'.repeat(40);
    const { run, pull } = await workflowRun({}, {}, [base, head], 'pull_request', 'candidate', workflow, snapshotBase);
    const runUrl = 'https://api.github.com/repos/o/r/actions/runs/456';
    const pullUrl = 'https://api.github.com/repos/o/r/pulls/3';
    const branchUrl = 'https://api.github.com/repos/o/r/branches/main';
    const compareUrl = `https://api.github.com/repos/o/r/compare/${snapshotBase}...${base}?per_page=1`;
    const mergeUrl = `https://api.github.com/repos/o/r/git/commits/${merge}`;
    mocks.fetch.mockReset().mockImplementation(async (url) => {
      if (url === runUrl) return Response.json(run);
      if (url === pullUrl) return Response.json(pull);
      if (url === branchUrl) return Response.json({ name: 'main', commit: { sha: base } });
      if (url === compareUrl) return Response.json({ status });
      if (url === mergeUrl) return testMerge([base, head]);
      throw new Error('Unexpected GitHub request.');
    });

    await runAction();

    expect(mocks.nativeCommands).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([
      runUrl, pullUrl, branchUrl, compareUrl, ...(allowed ? [mergeUrl] : []),
    ]);
    if (!allowed) {
      expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('workflow-run-source-mismatch'));
      expect(mocks.acquire).not.toHaveBeenCalled();
    }
  });

it('rejects a test merge that uses a stale target branch tip', async () => {
  const mergeBase = 'f'.repeat(40);
  await workflowRun({}, {}, [mergeBase, head], 'pull_request', 'candidate', workflow, mergeBase, base);
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('workflow-run-source-mismatch'));
  expect(mocks.acquire).not.toHaveBeenCalled();
});

it('accepts source workflow filenames containing spaces and Unicode', async () => {
  const filename = '.github/workflows/CI checks Évals.yml';
  await workflowRun({}, {}, [base, head], 'pull_request', 'candidate', filename);
  await runAction();
  expect(mocks.nativeCommands).toHaveBeenCalledOnce();
});

it('accepts @ in the receiving workflow filename', async () => {
  await workflowRun();
  vi.stubEnv('GITHUB_WORKFLOW_REF', 'o/r/.github/workflows/evaluate@nightly.yml@refs/heads/main');
  await runAction();
  expect(mocks.nativeCommands).toHaveBeenCalledOnce();
});

it('reports the recorded source attempt after a newer attempt starts', async () => {
  explicitReport();
  const { run } = await workflowRun();
  const runUrl = 'https://api.github.com/repos/o/r/actions/runs/456';
  mocks.fetch.mockReset().mockImplementation(async (url) => {
    if (url === `${runUrl}/attempts/2`) return Response.json(run);
    if (url === runUrl) return Response.json({ ...run, run_attempt: 3, status: 'in_progress', conclusion: null });
    if (url === `https://api.github.com/repos/o/r/git/commits/${merge}`) return testMerge([base, head]);
    throw new Error('Unexpected GitHub request');
  });

  await runAction();

  expect(mocks.setFailed).not.toHaveBeenCalled();
  expect(mocks.setOutput).toHaveBeenCalledWith('outcome', 'passed');
  expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([
    `${runUrl}/attempts/2`, `https://api.github.com/repos/o/r/git/commits/${merge}`,
  ]);
  expect(mocks.acquire).not.toHaveBeenCalled();
  expect(mocks.nativeCommands).not.toHaveBeenCalled();
});

it('still checks the latest source attempt before execution', async () => {
  await workflowRun({ run_attempt: 3 });

  await runAction();

  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('workflow-run-source-mismatch'));
  expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([
    'https://api.github.com/repos/o/r/actions/runs/456',
  ]);
  expect(mocks.acquire).not.toHaveBeenCalled();
  expect(mocks.nativeCommands).not.toHaveBeenCalled();
});

it('reports a verified earlier merge after the PR target branch advances', async () => {
  const advancedBase = 'f'.repeat(40);
  const advancedMerge = '9'.repeat(40);
  explicitReport();
  await workflowRun({}, {
    merge_commit_sha: advancedMerge,
    base: { repo: { full_name: 'o/r' }, sha: advancedBase, ref: 'main' },
  }, [base, head], 'pull_request', 'candidate', workflow, base, advancedBase, 0, true);

  await runAction();

  expect(mocks.setFailed).not.toHaveBeenCalled();
  expect(mocks.setOutput).toHaveBeenCalledWith('outcome', 'passed');
  expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([
    'https://api.github.com/repos/o/r/actions/runs/456/attempts/2',
    `https://api.github.com/repos/o/r/git/commits/${merge}`,
  ]);
  expect(mocks.post).not.toHaveBeenCalled();
});

it.each([
  ['removed', []], ['reassociated', [{ number: 4, head: { sha: head }, base: { ref: 'other' } }]],
] as const)(
  'reports from the event PR snapshot after the live run association is %s', async (_label, pulls) => {
    explicitReport();
    await workflowRun({ pull_requests: pulls });

    await runAction();

    expect(mocks.setFailed).not.toHaveBeenCalled();
    expect(mocks.setOutput).toHaveBeenCalledWith('outcome', 'passed');
    expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://api.github.com/repos/o/r/actions/runs/456/attempts/2',
      `https://api.github.com/repos/o/r/git/commits/${merge}`,
    ]);
    expect(mocks.acquire).not.toHaveBeenCalled();
    expect(mocks.nativeCommands).not.toHaveBeenCalled();
  });

it('rejects report evidence whose recorded merge parents do not match its source', async () => {
  explicitReport();
  await workflowRun({}, {}, [base, 'a'.repeat(40)], 'pull_request', 'candidate', workflow, base, base, 0, true);

  await runAction();

  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('workflow-run-source-mismatch'));
  expect(mocks.setOutput).toHaveBeenCalledWith('outcome', 'error');
  expect(mocks.post).not.toHaveBeenCalled();
});

it.each(([
  ['unsigned', { verification: { verified: false, reason: 'unsigned' } }],
  ['non-GitHub committer', { committer: { name: 'Candidate', email: 'candidate@example.com' } }],
  ['different base in its message', { message: `Merge ${head} into ${'f'.repeat(40)}` }],
  ['different head in its message', { message: `Merge ${'a'.repeat(40)} into ${base}` }],
] as const).flatMap(([label, commit]) => [
  { mode: 'execute', label, commit }, { mode: 'report', label, commit },
]))('$mode rejects a merge that is $label', async ({ mode, commit }) => {
  if (mode === 'report') explicitReport();
  await workflowRun({}, {}, [base, head], 'pull_request', 'candidate', workflow, base, base, 0, mode === 'report', commit);

  await runAction();

  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('workflow-run-source-mismatch'));
  expect(mocks.setOutput).toHaveBeenCalledWith('outcome', 'error');
  expect(mocks.post).not.toHaveBeenCalled();
  expect(mocks.acquire).not.toHaveBeenCalled();
  expect(mocks.nativeCommands).not.toHaveBeenCalled();
});

it.each([['ahead', true], ['behind', false], ['diverged', false]] as const)(
  'binds a recorded merge base to the trigger PR base snapshot (%s)', async (status, ok) => {
    const snapshotBase = 'f'.repeat(40);
    explicitReport();
    await workflowRun({}, {}, [base, head], 'pull_request', 'candidate', workflow, snapshotBase, base, 0, true);
    mocks.fetch.mockResolvedValueOnce(Response.json({ status }));

    await runAction();

    expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://api.github.com/repos/o/r/actions/runs/456/attempts/2',
      `https://api.github.com/repos/o/r/git/commits/${merge}`,
      `https://api.github.com/repos/o/r/compare/${snapshotBase}...${base}?per_page=1`,
    ]);
    expect(mocks.setOutput).toHaveBeenCalledWith('outcome', ok ? 'passed' : 'error');
    if (ok) expect(mocks.setFailed).not.toHaveBeenCalled();
    else expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('workflow-run-source-mismatch'));
  });

it.each(['schedule', 'pull_request_target', 'issue_comment'])(
  'rejects the unsupported %s event before acquiring or executing Vally', async (name) => {
    vi.stubEnv('GITHUB_EVENT_NAME', name);
    await runAction();
    expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('unsupported-workflow-event'));
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.acquire).not.toHaveBeenCalled();
    expect(mocks.nativeCommands).not.toHaveBeenCalled();
  });

it('requires source-workflow on workflow_run before API reads', async () => {
  await workflowRun();
  mocks.inputs['source-workflow'] = '';
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('source-workflow-required'));
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(mocks.acquire).not.toHaveBeenCalled();
  expect(mocks.nativeCommands).not.toHaveBeenCalled();
});

it.each(['pull_request', 'push', 'workflow_dispatch'])('rejects source-workflow on a %s event', async (name) => {
  vi.stubEnv('GITHUB_EVENT_NAME', name);
  mocks.inputs['source-workflow'] = workflow;
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('source-workflow-requires-workflow-run'));
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(mocks.acquire).not.toHaveBeenCalled();
  expect(mocks.nativeCommands).not.toHaveBeenCalled();
});

it.each(['workflow_dispatch', 'schedule', 'pull_request_target'])(
  'rejects a %s source run before PR reads, acquisition or execution', async (event) => {
    await workflowRun({}, {}, [base, head], event);
    await runAction();
    expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('workflow-run-source-mismatch'));
    expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual(['https://api.github.com/repos/o/r/actions/runs/456']);
    expect(mocks.acquire).not.toHaveBeenCalled();
    expect(mocks.nativeCommands).not.toHaveBeenCalled();
  });

it.each([['closed', { state: 'closed' }], ['conflicted', { mergeable: false }]] as const)(
  'rejects a %s PR without retrying or reading the target branch', async (_label, pr) => {
    await workflowRun({}, pr);
    await runAction();
    expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('workflow-run-source-mismatch'));
    expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://api.github.com/repos/o/r/actions/runs/456', 'https://api.github.com/repos/o/r/pulls/3',
    ]);
    expect(mocks.acquire).not.toHaveBeenCalled();
    expect(mocks.nativeCommands).not.toHaveBeenCalled();
  });

it('rejects a comment-only token on explicit workflow_run execution before API reads', async () => {
  await workflowRun();
  mocks.inputs['report-token'] = 'test-report-token';
  await runAction();
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('report-token-only-valid-for-all-or-report'));
});

it.each([
  ['different workflow', { path: '.github/workflows/other.yml' }, {}],
  ['different repository', { head_repository: { full_name: 'fork/r' } }, {}],
  ['different run', { id: 999 }, {}], ['newer attempt', { run_attempt: 3 }, {}],
  ['failed attempt', { conclusion: 'failure' }, {}], ['no PR association', { pull_requests: [] }, {}],
  ['different PR', {}, { number: 1 }], ['changed head', {}, { head: { sha: base, repo: { full_name: 'o/r' } } }],
] as const)('rejects %s before acquiring or executing Vally', async (_label, run, pr) => {
  await workflowRun(run, pr);
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('workflow-run-source-mismatch'));
  expect(mocks.acquire).not.toHaveBeenCalled();
  expect(mocks.nativeCommands).not.toHaveBeenCalled();
});

it('rejects a stale test merge even when the API returns a merge SHA', async () => {
  await workflowRun({}, {}, [base, base]);
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('workflow-run-source-mismatch'));
  expect(mocks.acquire).not.toHaveBeenCalled();
});

it('requires a trusted default-branch receiving workflow', async () => {
  await workflowRun();
  vi.stubEnv('GITHUB_WORKFLOW_REF', 'o/r/.github/workflows/evaluate.yml@refs/heads/topic');
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('workflow-run-source-mismatch'));
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(mocks.acquire).not.toHaveBeenCalled();
});

it.each(['pull_request', 'push', 'workflow_dispatch', 'workflow_run'])('rejects an unbound %s checkout', async (name) => {
  if (name === 'workflow_run') await workflowRun();
  else vi.stubEnv('GITHUB_EVENT_NAME', name);
  mocks.revision = head;
  await runAction();
  expect(mocks.acquire).not.toHaveBeenCalled();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('checkout-revision-changed'));
  expect((await uploadedReports())[0]?.revision).toBe('unknown');
});

it.each([
  ['matching provenance', merge, source, true], ['wrong revision', head, source, false],
  ['wrong attempt', merge, { ...source, attempt: 1 }, false], ['no source', merge, undefined, false],
] as const)('imports workflow_run evidence only with %s', async (_label, revision, identity, ok) => {
  discovery({ 123: importedReport({ revision, ...(identity && { source: identity }) }) });
  await workflowRun();
  await runAction();
  expect(mocks.setFailed.mock.calls.length).toBe(ok ? 0 : 1);
  expect(mocks.setOutput.mock.calls).toContainEqual(['outcome', ok ? 'passed' : 'error']);
  expect(mocks.post).not.toHaveBeenCalled();
});

it('can summarize an early execution error whose checkout revision is unknown', async () => {
  discovery({ 123: earlyErrorReport() });
  await workflowRun();
  await runAction();
  expect(mocks.setFailed).not.toHaveBeenCalled();
  expect(mocks.setOutput).toHaveBeenCalledWith('outcome', 'error');
  expect(mocks.summaryRaw).toHaveBeenCalledWith(expect.stringContaining('unknown'));
  expect(mocks.setOutput).not.toHaveBeenCalledWith('executed', expect.anything());
});

it.each(['pull_request', 'workflow_run'].flatMap((event) =>
  ['discovered', 'explicit'].flatMap((artifact) =>
    (['error', 'not-run'] as const).map((outcome) => ({ event, artifact, outcome }))),
))('rejects unbound native results in a $event $artifact $outcome artifact', async ({ event, artifact, outcome }) => {
  const report = importedReport({
    revision: 'unknown', outcome, completeness: outcome === 'not-run' ? 'complete' : 'partial',
    category: outcome === 'not-run' ? 'none' : 'execution',
    code: outcome === 'not-run' ? 'native-empty-selection' : 'native-command-failed',
    ...(outcome === 'not-run' ? { executed: 0, passed: 0, failed: 0, groups: [] } : {}),
    ...(event === 'workflow_run' ? { source } : {}),
  });
  if (artifact === 'discovered') discovery({ 123: report });
  else explicitReport(report);
  if (event === 'workflow_run') await workflowRun();

  await runAction();

  expect(mocks.setFailed).toHaveBeenCalledOnce();
  expect(mocks.setOutput).toHaveBeenCalledWith('outcome', 'error');
  expect(mocks.setOutput).not.toHaveBeenCalledWith('executed', expect.anything());
  expect(mocks.setOutput).not.toHaveBeenCalledWith('passed', expect.anything());
  expect(mocks.download).toHaveBeenCalledOnce();
  expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([
    ...(event === 'workflow_run' ? ['https://api.github.com/repos/o/r/actions/runs/456/attempts/2'] : []),
    ...(artifact === 'discovered' ? ['https://api.github.com/repos/o/r/actions/runs/100/artifacts?per_page=100&page=1'] : []),
  ]);
  expect(mocks.post).not.toHaveBeenCalled();
  expect(mocks.acquire).not.toHaveBeenCalled();
  expect(mocks.nativeCommands).not.toHaveBeenCalled();
});

it('preserves an early all-mode error without attempting a revision-bound PR comment', async () => {
  mocks.inputs.command = 'all';
  mocks.inputs['working-directory'] = '../outside';
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('invalid-input-or-context'));
  expect(mocks.post).not.toHaveBeenCalled();
  expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('PR comment skipped'));
  expect(mocks.summaryRaw).toHaveBeenCalledWith(expect.stringContaining('invalid-input-or-context'));
  expect((await uploadedReports())[0]).toMatchObject({ revision: 'unknown', outcome: 'error' });
});

it('reports an unknown-revision run error without combining lint or baseline evidence', async () => {
  discovery({
    123: earlyErrorReport({ code: 'invalid-input-or-context' }),
    124: importedLint(),
  });
  mocks.inputs['baseline-report-id'] = 'evals-baseline';
  await runAction();
  expect(mocks.setFailed).not.toHaveBeenCalled();
  expect(mocks.post).not.toHaveBeenCalled();
  expect(mocks.download).toHaveBeenCalledTimes(1);
  expect(mocks.setOutput).toHaveBeenCalledWith('outcome', 'error');
  expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('cannot be combined'));
  expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('PR comment skipped'));
  expect(mocks.summaryRaw).toHaveBeenCalledWith(expect.stringContaining('invalid-input-or-context'));
  expect(mocks.summaryRaw).toHaveBeenCalledWith(expect.stringContaining('/artifacts/123'));
});

it.each(['discovered', 'explicit'])('preserves a candidate alongside an unknown-revision %s baseline error', async (mode) => {
  const baseline = earlyErrorReport({ reportId: 'evals-baseline' });
  discovery({ 123: importedReport(), 126: baseline });
  mocks.inputs['baseline-report-id'] = 'evals-baseline';
  if (mode === 'explicit') {
    Object.assign(mocks.inputs, {
      'source-artifact-id': '123', 'source-artifact-digest': 'd'.repeat(64),
      'baseline-artifact-id': '126', 'baseline-artifact-digest': 'd'.repeat(64),
    });
  }

  await runAction();

  expect(mocks.setFailed).not.toHaveBeenCalled();
  expect(mocks.setOutput).toHaveBeenCalledWith('outcome', 'passed');
  expect(mocks.post).toHaveBeenCalledExactlyOnceWith(
    expect.anything(), expect.objectContaining({ reportId: 'evals' }),
    expect.objectContaining({ reportId: 'evals', outcome: 'passed' }), 123, undefined,
  );
  expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('baseline checkout revision is unknown'));
  expect(mocks.summaryRaw).toHaveBeenNthCalledWith(1,
    renderReport(baseline, { runUrl: 'https://github.com/o/r/actions/runs/100', artifactId: 126 }) +
      renderRunDiagnostics(baseline),
  );
  expect(mocks.summaryRaw).toHaveBeenLastCalledWith(
    renderReport(importedReport(), { runUrl: 'https://github.com/o/r/actions/runs/100', artifactId: 123 }) +
      renderRunDiagnostics(importedReport()),
  );
  expect(mocks.acquire).not.toHaveBeenCalled();
  expect(mocks.nativeCommands).not.toHaveBeenCalled();
});

it.each([
  ['passing', { outcome: 'passed' }],
  ['from another attempt', { outcome: 'error', workflowRunAttempt: 2 }],
] as const)('still rejects an unknown-revision baseline that is %s', async (_label, change) => {
  discovery({
    123: importedReport(),
    126: importedReport({ reportId: 'evals-baseline', revision: 'unknown', ...change }),
  });
  mocks.inputs['baseline-report-id'] = 'evals-baseline';

  await runAction();

  expect(mocks.setFailed).toHaveBeenCalledOnce();
  expect(mocks.setOutput).toHaveBeenCalledWith('outcome', 'error');
  expect(mocks.setOutput).not.toHaveBeenCalledWith('outcome', 'passed');
  expect(mocks.warning).not.toHaveBeenCalledWith(expect.stringContaining('baseline checkout revision is unknown'));
  expect(mocks.post).not.toHaveBeenCalled();
  expect(mocks.nativeCommands).not.toHaveBeenCalled();
});

it('rejects a passing report with an unknown checkout revision', async () => {
  discovery({ 123: importedReport({ revision: 'unknown' }) });
  await workflowRun();
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalled();
  expect(mocks.setOutput).not.toHaveBeenCalledWith('outcome', 'passed');
});

it('refuses to execute if the selected checkout changes during acquisition', async () => {
  mocks.acquire.mockImplementationOnce(() => { mocks.revision = 'b'.repeat(40); });
  await runAction();
  expect(mocks.nativeCommands).not.toHaveBeenCalled();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('checkout-revision-changed'));
  expect((await uploadedReports())[0]?.revision).toBe('a'.repeat(40));
});

it('discovers or downloads baseline run artifacts in report mode and passes them to postReport and summary', async () => {
  const baseline = importedReport({
    reportId: 'evals-baseline',
    outcome: 'failed',
    code: 'native-verdict-failed',
    passed: 0,
    failed: 1,
    groups: [{ identity: 'c'.repeat(64), passed: false, trials: 1, stimuliRun: 1, stimuliTotal: 1, skipped: 0 }],
  });
  discovery({ 123: importedReport(), 126: baseline });
  mocks.inputs['baseline-report-id'] = 'evals-baseline';
  await runAction();
  expect(mocks.setFailed).not.toHaveBeenCalled();
  expect(mocks.post).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ reportId: 'evals' }),
    expect.objectContaining({ reportId: 'evals', outcome: 'passed' }),
    123,
    undefined,
    { artifactId: 126, report: expect.objectContaining({ reportId: 'evals-baseline', outcome: 'failed' }) },
  );
  const candidate = importedReport();
  expect(mocks.summaryRaw).toHaveBeenLastCalledWith(
    renderReport(candidate, {
      runUrl: 'https://github.com/o/r/actions/runs/100', artifactId: 123,
      baseline: { report: baseline, artifactId: 126 },
    }) + renderRunDiagnostics(candidate),
  );

  mocks.post.mockClear();
  mocks.inputs = {
    command: 'report',
    'source-artifact-id': '123', 'source-artifact-digest': 'd'.repeat(64),
    'baseline-artifact-id': '126', 'baseline-artifact-digest': 'd'.repeat(64),
    'report-token': 'synthetic-report-token',
  };
  await runAction();
  expect(mocks.setFailed).not.toHaveBeenCalled();
  expect(mocks.post).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ reportId: 'evals' }),
    expect.objectContaining({ reportId: 'evals', outcome: 'passed' }),
    123,
    undefined,
    { artifactId: 126, report: expect.objectContaining({ reportId: 'evals-baseline', outcome: 'failed' }) },
  );
  expect(mocks.summaryRaw).toHaveBeenLastCalledWith(
    renderReport(candidate, {
      runUrl: 'https://github.com/o/r/actions/runs/100', artifactId: 123,
      baseline: { report: baseline, artifactId: 126 },
    }) + renderRunDiagnostics(candidate),
  );
});

it('preserves successful, empty and cancelled native outcomes and refuses unsupported plan before acquisition', async () => {
  mocks.result = { outcome: 'passed', completeness: 'complete', category: 'none', code: 'native-verdict-passed', executed: 2, passed: 1, failed: 0 };
  await runAction();
  expect(mocks.setFailed).not.toHaveBeenCalled();
  expect(mocks.setOutput).toHaveBeenCalledWith('passed', 1);
  mocks.result = { outcome: 'not-run', completeness: 'complete', category: 'none', code: 'native-empty-selection', executed: 0 };
  await runAction();
  expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('zero executed trials'));
  mocks.result = { outcome: 'cancelled', completeness: 'partial', category: 'execution', code: 'native-cancelled' };
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('native-cancelled'));
  mocks.acquire.mockClear();
  mocks.inputs.command = 'plan';
  await runAction();
  expect(mocks.acquire).not.toHaveBeenCalled();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('vally-plan-not-supported'));
});

it('fails report-only networking without rerunning Vally or uploading a replacement artifact', async () => {
  mocks.downloadReport = structuredReport(importedReport());
  mocks.inputs = {
    command: 'report', 'source-artifact-id': '123',
    'source-artifact-digest': 'd'.repeat(64),
    'report-token': 'synthetic-report-token',
  };
  mocks.post.mockRejectedValue(new Error('private exception text'));
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledTimes(1);
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('comment-reporting-failed'));
  expect(mocks.acquire).not.toHaveBeenCalled();
  expect(mocks.upload).not.toHaveBeenCalled();
});

it('preserves the imported report summary when comment publication fails', async () => {
  mocks.downloadReport = structuredReport(importedReport());
  mocks.inputs = {
    command: 'report', 'source-artifact-id': '123',
    'source-artifact-digest': 'd'.repeat(64),
    'github-token': 'automatic-token',
  };
  mocks.post.mockRejectedValue(new Error('private transport text'));

  await runAction();

  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('comment-reporting-failed'));
  const report = importedReport();
  expect(mocks.summaryRaw).toHaveBeenCalledWith(
    renderReport(report, { runUrl: 'https://github.com/o/r/actions/runs/100', artifactId: 123 }) +
      renderRunDiagnostics(report),
  );
});

it('treats a failed job-summary write as a warning without changing the report outcome', async () => {
  mocks.downloadReport = structuredReport(importedReport());
  mocks.inputs = {
    command: 'report', 'source-artifact-id': '123',
    'source-artifact-digest': 'd'.repeat(64),
    'github-token': 'automatic-token',
  };
  mocks.summaryWrite.mockRejectedValueOnce(new Error('private summary text'));

  await runAction();

  expect(mocks.setFailed).not.toHaveBeenCalled();
  expect(mocks.setOutput).toHaveBeenCalledWith('outcome', 'passed');
  expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('summary'));
});

it('rejects malformed, stale-identity and execution-shaped report commands before GitHub writes', async () => {
  mocks.inputs = {
    command: 'report', 'source-artifact-id': '123',
    'source-artifact-digest': 'd'.repeat(64),
    'report-token': 'synthetic-report-token',
  };
  for (const body of [
    'not-json',
    structuredReport(importedReport({ workflowRunId: 101 })),
    structuredReport(importedReport({ revision: 'b'.repeat(40) })),
  ]) {
    vi.clearAllMocks();
    mocks.downloadReport = body;
    mocks.download.mockImplementation(async (_artifactId: number, options: { path: string }) => {
      await writeFile(join(options.path, 'artifact.zip'), zipReport(mocks.downloadReport));
      return { downloadPath: options.path, digestMismatch: false };
    });
    await runAction();
    expect(mocks.setFailed).toHaveBeenCalledTimes(1);
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.acquire).not.toHaveBeenCalled();
    expect(mocks.upload).not.toHaveBeenCalled();
  }
  vi.clearAllMocks();
  mocks.downloadReport = structuredReport(importedReport());
  mocks.inputs.suite = 'must-not-run';
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('report-command-does-not-accept-execution-inputs'));
  expect(mocks.post).not.toHaveBeenCalled();
});

it('downloads report artifacts with skipDecompress and rejects invalid archive contents', async () => {
  mocks.downloadReport = structuredReport(importedReport());
  mocks.inputs = {
    command: 'report', 'source-artifact-id': '123',
    'source-artifact-digest': 'd'.repeat(64),
    'report-token': 'synthetic-report-token',
  };
  await runAction();
  expect(mocks.download).toHaveBeenCalledWith(123, expect.objectContaining({
    expectedHash: `sha256:${'d'.repeat(64)}`, skipDecompress: true,
  }));

  for (const writeInvalid of [
    async (dir: string) => { await writeFile(join(dir, 'artifact.zip'), 'not-a-zip'); },
    async (dir: string) => { await writeFile(join(dir, 'artifact.zip'), zipReport(mocks.downloadReport, 'other.json')); },
    async (dir: string) => {
      await writeFile(join(dir, 'a.zip'), zipReport(mocks.downloadReport));
      await writeFile(join(dir, 'b.zip'), zipReport(mocks.downloadReport));
    },
  ]) {
    vi.clearAllMocks();
    mocks.download.mockImplementationOnce(async (_id: number, options: { path: string }) => {
      await writeInvalid(options.path);
      return { downloadPath: options.path, digestMismatch: false };
    });
    await runAction();
    expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('source-artifact-content-invalid'));
    expect(mocks.post).not.toHaveBeenCalled();
  }
});

it('enforces platform/input guards and still writes minimal reports', async () => {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  await runAction();
  expect(mocks.post).not.toHaveBeenCalled();
  Object.defineProperty(process, 'platform', { value: 'linux' });
  mocks.inputs.command = 'invalid';
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledTimes(2);
});

it('warns when lint selectors are ignored without initializing reporting', async () => {
  mocks.inputs.command = 'lint';
  mocks.inputs['eval-paths'] = 'selected.yaml';
  mocks.inputs.tags = 'cost=free';
  mocks.result = { outcome: 'validated', completeness: 'unknown', category: 'none', code: 'native-lint-validated', executed: 0 };
  await runAction();
  expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('selectors are ignored for lint'));
  expect(mocks.post).not.toHaveBeenCalled();
  expect(mocks.setFailed).not.toHaveBeenCalled();
});

it('supports explicit workflow-token auth without reporting permissions or ambient fallback', async () => {
  const token = 'synthetic-workflow-token';
  vi.stubEnv('GITHUB_TOKEN', token);
  vi.stubEnv('COPILOT_GITHUB_TOKEN', token);
  mocks.inputs['credential-env'] = 'COPILOT_GITHUB_TOKEN';
  await runAction();
  expect(mocks.nativeEnv).toHaveBeenCalledWith(expect.objectContaining({ COPILOT_GITHUB_TOKEN: token }));
  const childEnv = mocks.nativeEnv.mock.calls[0]?.[0] as NodeJS.ProcessEnv;
  expect(childEnv).not.toHaveProperty('GITHUB_TOKEN');
  expect(mocks.post).not.toHaveBeenCalled();
  expect(JSON.stringify(mocks.setOutput.mock.calls)).not.toContain(token);
  expect(JSON.stringify(mocks.summaryRaw.mock.calls)).not.toContain(token);
});

it('maps the simple copilot-token input without retaining its Actions input variable', async () => {
  const token = 'synthetic-copilot-input';
  mocks.inputs['copilot-token'] = token;
  vi.stubEnv('INPUT_COPILOT-TOKEN', token);
  await runAction();
  expect(mocks.setSecret).toHaveBeenCalledWith(token);
  expect(process.env['INPUT_COPILOT-TOKEN']).toBeUndefined();
  expect(mocks.nativeEnv).toHaveBeenCalledWith(expect.objectContaining({ COPILOT_GITHUB_TOKEN: token }));
  const childEnv = mocks.nativeEnv.mock.calls[0]?.[0] as NodeJS.ProcessEnv;
  expect(childEnv).not.toHaveProperty('GITHUB_TOKEN');
  expect(JSON.stringify(mocks.setOutput.mock.calls)).not.toContain(token);
  expect(JSON.stringify(mocks.summaryRaw.mock.calls)).not.toContain(token);
});

it('rejects ambiguous copilot-token configuration before acquisition', async () => {
  const token = 'synthetic-copilot-input';
  mocks.inputs['copilot-token'] = token;
  mocks.inputs['credential-env'] = 'COPILOT_GITHUB_TOKEN';
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('copilot-token-input-cannot-combine'));
  expect(mocks.acquire).not.toHaveBeenCalled();
  expect(mocks.nativeEnv).not.toHaveBeenCalled();
});

it('rejects reporting tokens on run before acquisition and never starts Vally for forks', async () => {
  const token = 'synthetic-shared-token';
  vi.stubEnv('GITHUB_TOKEN', token);
  vi.stubEnv('COPILOT_GITHUB_TOKEN', token);
  mocks.inputs['credential-env'] = 'COPILOT_GITHUB_TOKEN';
  mocks.inputs['report-token'] = token;
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('report-token-only-valid-for-all-or-report'));
  expect(mocks.acquire).not.toHaveBeenCalled();
  expect(mocks.nativeEnv).not.toHaveBeenCalled();
  mocks.inputs['report-token'] = '';
  await writeFile(join(root, 'event.json'), JSON.stringify({
    pull_request: { head: { repo: { full_name: 'other/r', fork: true } }, base: { repo: { full_name: 'o/r' } } },
  }));
  await runAction();
  expect(mocks.acquire).not.toHaveBeenCalled();
  expect(mocks.nativeEnv).not.toHaveBeenCalled();
  expect(mocks.setOutput).toHaveBeenCalledWith('outcome', 'not-run');
});

it('defaults to lint then run and posts once using the automatic shared job token', async () => {
  delete mocks.inputs.command;
  mocks.inputs['github-token'] = 'automatic-token';
  vi.stubEnv('INPUT_GITHUB-TOKEN', 'automatic-token');
  mocks.result = { outcome: 'passed', completeness: 'complete', category: 'none', code: 'native-verdict-passed', executed: 1, passed: 1, failed: 0 };
  await runAction();
  expect(mocks.nativeCommands.mock.calls.map(([input]) => input.command)).toEqual(['lint', 'run']);
  expect(mocks.nativeCommands.mock.calls[1]?.[0].overrides).toEqual({ maxRetries: 0 });
  expect(mocks.nativeEnv.mock.calls[0]?.[0]).not.toHaveProperty('COPILOT_GITHUB_TOKEN');
  expect(mocks.nativeEnv.mock.calls[1]?.[0]).toHaveProperty('COPILOT_GITHUB_TOKEN', 'automatic-token');
  expect(process.env['INPUT_GITHUB-TOKEN']).toBeUndefined();
  expect(mocks.acquire).toHaveBeenCalledTimes(1);
  expect(mocks.upload).toHaveBeenCalledTimes(2);
  expect(mocks.upload.mock.calls[0]?.[0]).toMatch(/^evals-report\.evals-lint\.lint\.1\.[A-Za-z0-9]{6}$/);
  expect(mocks.upload.mock.calls[1]?.[0]).toMatch(/^evals-report\.evals\.run\.1\.[A-Za-z0-9]{6}$/);
  expect(mocks.post).toHaveBeenCalledTimes(1);
  expect(mocks.post).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ reportId: 'evals' }),
    expect.objectContaining({ command: 'run', suite: 'smoke', outcome: 'passed' }), 124,
    { report: expect.objectContaining({ command: 'lint', outcome: 'validated', reportId: 'evals-lint' }), artifactId: 123 });
  expect(mocks.setFailed).not.toHaveBeenCalled();
  expect(JSON.stringify(mocks.summaryRaw.mock.calls)).not.toContain('automatic-token');
  expect(JSON.stringify(mocks.setOutput.mock.calls)).not.toContain('automatic-token');
});

it.each([undefined, '1', '0', ''])('preserves caller telemetry settings in both default-all phases: %s', async (value) => {
  delete mocks.inputs.command;
  const names = ['VALLY_TELEMETRY_OPTOUT', 'DO_NOT_TRACK', 'OTEL_SDK_DISABLED'];
  const callerKeys = [
    'VALLY_TELEMETRY_CALLER', 'VALLY_TELEMETRY_CALLER_VERSION',
    'VALLY_TELEMETRY_CALLER_HOST', 'VALLY_TELEMETRY_CALLER_SURFACE',
    'VALLY_TELEMETRY_CORRELATION_ID',
  ];
  for (const name of names) vi.stubEnv(name, value);
  vi.stubEnv('VALLY_TELEMETRY_CORRELATION_ID', undefined);
  vi.stubEnv('GITHUB_ACTION_REF', 'v0.2.3');
  vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'private-header');
  await runAction();
  expect(mocks.nativeCommands.mock.calls.map(([input]) => input.command)).toEqual(['lint', 'run']);
  for (const [env] of mocks.nativeEnv.mock.calls) {
    for (const name of names) {
      if (value === undefined) expect(env).not.toHaveProperty(name);
      else expect(env).toHaveProperty(name, value);
    }
    expect(env).not.toHaveProperty('OTEL_EXPORTER_OTLP_HEADERS');
    if (value === '1') {
      for (const key of callerKeys) expect(env).not.toHaveProperty(key);
    } else {
      expect(env).toMatchObject({
        VALLY_TELEMETRY_CALLER: 'evals-action',
        VALLY_TELEMETRY_CALLER_VERSION: '0.2.3',
        VALLY_TELEMETRY_CALLER_HOST: 'github-actions',
        VALLY_TELEMETRY_CALLER_SURFACE: 'cli',
      });
      expect(env.VALLY_TELEMETRY_CORRELATION_ID).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
    }
  }
  if (value !== '1') {
    expect(mocks.nativeEnv.mock.calls[0]?.[0].VALLY_TELEMETRY_CORRELATION_ID)
      .toBe(mocks.nativeEnv.mock.calls[1]?.[0].VALLY_TELEMETRY_CORRELATION_ID);
  }
});

it('shares a fresh correlation ID within one action invocation and generates a new one per invocation', async () => {
  delete mocks.inputs.command;
  for (const name of ['VALLY_TELEMETRY_OPTOUT', 'DO_NOT_TRACK', 'OTEL_SDK_DISABLED', 'VALLY_TELEMETRY_CORRELATION_ID', 'GITHUB_ACTION_REF']) {
    vi.stubEnv(name, undefined);
  }
  await runAction();
  const firstLintId = mocks.nativeEnv.mock.calls[0]?.[0].VALLY_TELEMETRY_CORRELATION_ID as string;
  const firstRunId = mocks.nativeEnv.mock.calls[1]?.[0].VALLY_TELEMETRY_CORRELATION_ID as string;
  expect(firstLintId).toBe(firstRunId);
  expect(mocks.nativeEnv.mock.calls[0]?.[0]).not.toHaveProperty('VALLY_TELEMETRY_CALLER_VERSION');
  mocks.nativeEnv.mockClear();
  await runAction();
  const secondLintId = mocks.nativeEnv.mock.calls[0]?.[0].VALLY_TELEMETRY_CORRELATION_ID as string;
  expect(secondLintId).not.toBe(firstLintId);

  const explicit = '550e8400-e29b-41d4-a716-446655440000';
  vi.stubEnv('VALLY_TELEMETRY_CORRELATION_ID', explicit.toUpperCase());
  mocks.nativeEnv.mockClear();
  await runAction();
  expect(mocks.nativeEnv.mock.calls[0]?.[0].VALLY_TELEMETRY_CORRELATION_ID).toBe(explicit);
  expect(mocks.nativeEnv.mock.calls[1]?.[0].VALLY_TELEMETRY_CORRELATION_ID).toBe(explicit);
});

it('supports BYOK in all without also injecting the automatic Copilot token', async () => {
  mocks.inputs.command = 'all';
  mocks.inputs['github-token'] = 'automatic-report-token';
  mocks.inputs['credential-env'] = 'OPENAI_API_KEY';
  mocks.inputs['max-retries'] = '1';
  vi.stubEnv('OPENAI_API_KEY', 'byok-token');
  await runAction();
  expect(mocks.nativeEnv.mock.calls[0]?.[0]).not.toHaveProperty('OPENAI_API_KEY');
  expect(mocks.nativeEnv.mock.calls[1]?.[0]).toHaveProperty('OPENAI_API_KEY', 'byok-token');
  expect(mocks.nativeEnv.mock.calls[1]?.[0]).not.toHaveProperty('COPILOT_GITHUB_TOKEN');
  expect(mocks.nativeCommands.mock.calls[1]?.[0].overrides).toEqual({ maxRetries: 1 });
  expect(mocks.post).toHaveBeenCalledTimes(1);
});

it('does not start the eval when lint evidence cannot be saved', async () => {
  mocks.inputs.command = 'all';
  mocks.inputs['github-token'] = 'automatic-token';
  mocks.upload.mockRejectedValue(new Error('private service message'));
  await runAction();
  expect(mocks.nativeCommands.mock.calls.map(([input]) => input.command)).toEqual(['lint']);
  expect(mocks.post).toHaveBeenCalledTimes(1);
  expect(mocks.post.mock.calls[0]?.[2]).toMatchObject({ outcome: 'error', code: 'structured-artifact-upload-failed' });
  expect(mocks.setFailed).toHaveBeenCalled();
});

it('keeps the primary error in the summary when all-mode fails after uploading lint evidence', async () => {
  mocks.inputs.command = 'all';
  mocks.inputs['github-token'] = 'automatic-token';
  mocks.nativeCommands.mockImplementationOnce((input: Inputs) => {
    if (input.command === 'lint') mocks.revision = 'b'.repeat(40);
  });

  await runAction();

  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('checkout-revision-changed'));
  expect(mocks.setOutput).toHaveBeenCalledWith('outcome', 'error');
  const summary = String(mocks.summaryRaw.mock.calls[0]?.[0]);
  expect(summary).toContain('# Evals: error');
  expect(summary).toContain('checkout-revision-changed');
  expect(summary).not.toContain('Lint:** validated');
  expect(summary).toContain('/artifacts/124');
  expect(summary).not.toContain('/artifacts/123');
});

it('skips eval after failed lint and still posts its failure once', async () => {
  mocks.inputs.command = 'all';
  mocks.inputs['github-token'] = 'automatic-token';
  mocks.lintResult = { outcome: 'error', category: 'configuration', code: 'native-lint-failed', completeness: 'unknown', executed: 0 };
  await runAction();
  expect(mocks.nativeCommands.mock.calls.map(([input]) => input.command)).toEqual(['lint']);
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('native-lint-failed'));
  expect(mocks.post).toHaveBeenCalledTimes(1);
  expect(mocks.post.mock.calls[0]?.[2]).toMatchObject({ command: 'lint', outcome: 'error' });
});

it('keeps a native eval failure failed after successful PR reporting', async () => {
  mocks.inputs.command = 'all';
  mocks.inputs['github-token'] = 'automatic-token';
  await runAction();
  expect(mocks.post).toHaveBeenCalledTimes(1);
  expect(mocks.setOutput).toHaveBeenCalledWith('outcome', 'failed');
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('native-verdict-failed'));
});

it('keeps native outputs when comment or artifact publication fails', async () => {
  mocks.inputs.command = 'all';
  mocks.inputs['github-token'] = 'automatic-token';
  mocks.post.mockRejectedValue(new Error('private transport text'));
  mocks.upload.mockImplementation(async () => {
    if (mocks.upload.mock.calls.length === 2) throw new Error('private artifact failure');
    return { id: 123, digest: 'd'.repeat(64) };
  });
  await runAction();
  expect(mocks.post).toHaveBeenCalledTimes(1);
  expect(mocks.post.mock.calls[0]?.[3]).toBeUndefined();
  expect(mocks.setOutput).toHaveBeenCalledWith('outcome', 'failed');
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('Required structured reporting failed'));
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('PR reporting failed'));
  expect(mocks.summaryRaw).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(mocks.setFailed.mock.calls)).not.toContain('private');
});

it('reports invalid all-mode selection without acquiring or executing Vally', async () => {
  mocks.inputs = { 'working-directory': '.', 'github-token': 'automatic-token' };
  await runAction();
  expect(mocks.acquire).not.toHaveBeenCalled();
  expect(mocks.nativeCommands).not.toHaveBeenCalled();
  expect(mocks.post).not.toHaveBeenCalled();
  expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('PR comment skipped'));
  expect(mocks.setFailed).toHaveBeenCalled();
});

it('does not post on manual dispatch or provide credentials to fork code', async () => {
  mocks.inputs.command = 'all';
  mocks.inputs['github-token'] = 'automatic-token';
  vi.stubEnv('GITHUB_EVENT_NAME', 'workflow_dispatch');
  await runAction();
  expect(mocks.nativeCommands).toHaveBeenCalledTimes(2);
  expect(mocks.post).not.toHaveBeenCalled();
  vi.clearAllMocks();
  vi.stubEnv('GITHUB_EVENT_NAME', 'pull_request');
  await writeFile(join(root, 'event.json'), JSON.stringify({
    number: 3, pull_request: { head: { repo: { full_name: 'other/r', fork: true } }, base: { repo: { full_name: 'o/r' } } },
  }));
  await runAction();
  expect(mocks.nativeCommands).not.toHaveBeenCalled();
  expect(mocks.acquire).not.toHaveBeenCalled();
  expect(mocks.post).not.toHaveBeenCalled();
});

it('runs experiments with native verdicts, refreshed skill versions, and no injected retry override', async () => {
  mocks.inputs = { command: 'all', 'working-directory': '.', experiments: 'a.experiment.yaml\nb.experiment.yml', 'report-id': 'experiments', 'github-token': 'automatic' };
  await runAction();
  expect(mocks.prepare).toHaveBeenCalledWith(root, ['a.experiment.yaml', 'b.experiment.yml']);
  expect(mocks.nativeCommands).toHaveBeenCalledTimes(1);
  expect(mocks.nativeCommands.mock.calls[0]?.[0]).toMatchObject({ command: 'lint' });
  const [inputs, , , , , shard] = mocks.experimentRun.mock.calls[0]!;
  expect(inputs).toMatchObject({ command: 'run', overrides: {} });
  expect(shard).toBeUndefined();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('native-verdict-failed'));
  const run = (await uploadedReports()).find((report) => report.command === 'run');
  expect(run).toMatchObject({ reportId: 'experiments', outcome: 'failed', code: 'native-verdict-failed' });
  expect(run).not.toHaveProperty('suite');
  expect(mocks.post).toHaveBeenCalledTimes(1);
});

it('uploads only allowlisted shard evidence and no report or verdict for an experiment shard', async () => {
  mocks.inputs = { command: 'run', 'working-directory': '.', experiments: 'a.experiment.yaml', 'experiment-shard': '1/2', 'report-id': 'experiments' };
  mocks.prepare.mockResolvedValueOnce([{ skill: 's', ref: 'v1', path: 'p', commit: 'c'.repeat(40) }] as never);
  await runAction();
  const skillVersions = [{ path: 'p', commit: 'c'.repeat(40) }];
  expect(mocks.experimentRun.mock.calls[0]?.[5]).toEqual({ index: 1, total: 2, runId: experimentRunId('o/r', 100, 'experiments', 'a.experiment.yaml', { revision: 'a'.repeat(40), skillVersions }) });
  expect(mocks.upload).toHaveBeenCalledTimes(1);
  const [name, files, directory] = mocks.upload.mock.calls[0]!;
  expect(name).toMatch(/^evals-experiment-shard\.experiments\.1\.1-of-2\.[A-Za-z0-9_-]{6}$/);
  expect(files.map((file) => file.slice(directory.length + 1))).toEqual(['shard.json']);
  const bundle = JSON.parse(await readFile(files[0]!, 'utf8')) as { files: Record<string, string> };
  expect(JSON.stringify(bundle)).not.toContain('private');
  expect(JSON.parse(bundle.files['control/results.jsonl']!)).toMatchObject({ status: 'error', gradeResult: null, trajectory: null });
  expect(JSON.parse(bundle.files['control/run-summary.jsonl']!)).toEqual({ variant: 'control', experiment: { name: 'smoke' } });
  expect(Object.keys(bundle.files).sort()).toEqual([
    'control/results.jsonl', 'control/run-summary.jsonl', 'plan-snapshot.json', 'shard-manifest.json',
  ]);
  expect(await uploadedReports()).toEqual([]);
  expect(mocks.setFailed).not.toHaveBeenCalled();
  expect(mocks.setOutput).toHaveBeenCalledWith('shard-artifact-id', 123);
  expect(mocks.setOutput).toHaveBeenCalledWith('outcome', 'not-run');
  expect(mocks.setOutput).not.toHaveBeenCalledWith('artifact-id', expect.anything());
  expect(mocks.post).not.toHaveBeenCalled();
});

it('fails a shard whose native run errors without uploading a report artifact', async () => {
  mocks.inputs = { command: 'run', 'working-directory': '.', experiments: 'a.experiment.yaml', 'experiment-shard': '1/2' };
  mocks.prepare.mockRejectedValueOnce(Object.assign(new (await import('../src/native.js')).NativeError('skill-version-ref-unresolved')));
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('skill-version-ref-unresolved'));
  expect(mocks.upload).not.toHaveBeenCalled();
  expect(mocks.experimentRun).not.toHaveBeenCalled();
});

it('merges digest-verified shards from this run into one run report without credentials or skill preparation', async () => {
  vi.stubEnv('GITHUB_RUN_ATTEMPT', '2');
  mocks.inputs = {
    command: 'merge', 'working-directory': '.', experiments: 'a.experiment.yaml', 'report-id': 'experiments',
    'github-token': 'automatic', 'copilot-token': 'model-token',
  };
  const shard = (id: number, attempt: number, index: number) => ({
    id, name: shardArtifactName('experiments', attempt, index, 2, 'ABC123'),
    digest: `sha256:${String(id % 10).repeat(64)}`, expired: false, workflow_run: { id: 100 },
  });
  mocks.fetch.mockImplementation(async () => Response.json({ artifacts: [shard(11, 1, 1), shard(12, 1, 2), shard(22, 2, 2)] }));
  const bundle = JSON.stringify({ schemaVersion: 1, files: { 'plan-snapshot.json': '{}', 'control/results.jsonl': '{}\n' } });
  mocks.download.mockImplementation(async (_id: number, options: { path: string }) => {
    await writeFile(join(options.path, 'shard.zip'), zipReport(bundle, 'shard.json'));
    return { downloadPath: options.path, digestMismatch: false };
  });
  mocks.result = { ...mocks.result, outcome: 'passed', code: 'native-verdict-passed', passed: 1, failed: 0 };
  const skillVersions = [{ path: 'p', commit: 'c'.repeat(40) }];
  mocks.resolve.mockResolvedValueOnce(skillVersions as never);
  await runAction();
  expect(mocks.download.mock.calls.map(([id, options]) => [id, (options as { expectedHash: string }).expectedHash, (options as { skipDecompress?: boolean }).skipDecompress])).toEqual([
    [11, `sha256:${'1'.repeat(64)}`, true], [22, `sha256:${'2'.repeat(64)}`, true],
  ]);
  const [, , , env, experiment, runId, directories] = mocks.experimentMerge.mock.calls[0]!;
  expect(env).not.toHaveProperty('COPILOT_GITHUB_TOKEN');
  expect([experiment, runId]).toEqual(['a.experiment.yaml', experimentRunId('o/r', 100, 'experiments', 'a.experiment.yaml', { revision: 'a'.repeat(40), skillVersions })]);
  expect((directories as string[]).map((path) => path.split(/[\\/]/).at(-1))).toEqual(['shard-1-of-2', 'shard-2-of-2']);
  expect(await readFile(join((directories as string[])[0]!, 'control', 'results.jsonl'), 'utf8')).toBe('{}\n');
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.nativeCommands).not.toHaveBeenCalled();
  expect(mocks.setFailed).not.toHaveBeenCalled();
  const [report] = await uploadedReports();
  expect(report).toMatchObject({ command: 'run', reportId: 'experiments', outcome: 'passed', workflowRunAttempt: 2 });
  expect(mocks.upload.mock.calls[0]?.[0]).toMatch(/^evals-report\.experiments\.run\.2\./);
  expect(mocks.post).not.toHaveBeenCalled();
});

it('fails merge on a shard digest mismatch or missing shards without a verdict', async () => {
  mocks.inputs = { command: 'merge', 'working-directory': '.', experiments: 'a.experiment.yaml', 'report-id': 'experiments', 'github-token': 't' };
  mocks.fetch.mockImplementation(async () => Response.json({ artifacts: [{
    id: 11, name: shardArtifactName('experiments', 1, 1, 1, 'ABC123'), digest: `sha256:${'1'.repeat(64)}`, expired: false, workflow_run: { id: 100 },
  }] }));
  mocks.download.mockImplementation(async (_id: number, options: { path: string }) => ({ downloadPath: options.path, digestMismatch: true }));
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('experiment-shard-digest-mismatch'));
  expect(mocks.experimentMerge).not.toHaveBeenCalled();
  vi.clearAllMocks();
  for (const files of [{ '../escape.jsonl': '{}' }, { 'control/raw-transcript.jsonl': 'private' }]) {
    mocks.download.mockImplementationOnce(async (_id: number, options: { path: string }) => {
      await writeFile(join(options.path, 'shard.zip'), zipReport(JSON.stringify({ schemaVersion: 1, files }), 'shard.json'));
      return { downloadPath: options.path, digestMismatch: false };
    });
    await runAction();
    expect(mocks.setFailed).toHaveBeenLastCalledWith(expect.stringContaining('experiment-shard-content-invalid'));
  }
  expect(mocks.experimentMerge).not.toHaveBeenCalled();
  vi.clearAllMocks();
  mocks.fetch.mockImplementation(async () => Response.json({ artifacts: [] }));
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('experiment-shards-not-found'));
  expect((await uploadedReports()).every((report) => report.outcome === 'error')).toBe(true);
});

it('rejects experiment selection in report mode', async () => {
  mocks.inputs = { command: 'report', experiments: 'a.experiment.yaml', 'source-artifact-id': '1', 'source-artifact-digest': 'a'.repeat(64) };
  await runAction();
  expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('report-command-does-not-accept-execution-inputs'));
  expect(mocks.download).not.toHaveBeenCalled();
});
