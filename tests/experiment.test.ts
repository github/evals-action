import { afterEach, describe, expect, it } from 'vitest';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { experimentRunId, mergeExperiment, packShard, runExperiments, stageShard, unpackShard } from '../src/experiment.js';
import { parseInputs } from '../src/inputs.js';
import { nativeEnvironment } from '../src/native.js';
import { sha256, type EngineIdentity } from '../src/tooling.js';

const directories: string[] = [];
const TIMEOUT_MS = 120_000;
const noSkills = { revision: 'a'.repeat(40), skillVersions: [] };
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

const inputs = (overrides: Record<string, string> = {}) => parseInputs((key) => ({
  command: 'run', 'working-directory': '.', ...overrides,
})[key] ?? '');

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'evals experiment '));
  directories.push(root);
  const project = join(root, 'project with spaces');
  const output = join(root, 'native output');
  await mkdir(project);
  await mkdir(output);
  return { root, project, output };
}

async function fixture() {
  const { root, project, output } = await workspace();
  await cp(resolve('tests', 'fixtures'), project, { recursive: true });
  const manifest = createRequire(import.meta.url).resolve('@microsoft/vally-cli/package.json');
  const { version } = JSON.parse(await readFile(manifest, 'utf8')) as { version: string };
  const entry = join(dirname(manifest), 'dist', 'index.js');
  const engine: EngineIdentity = {
    entry, version, sha256: sha256(await readFile(entry)),
    integrity: 'pinned-development-fixture', dependencySha256: 'development-lockfile', lockSha256: 'development-lockfile',
  };
  const source = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    VALLY_TELEMETRY_OPTOUT: '1', DO_NOT_TRACK: '1', OTEL_SDK_DISABLED: 'true',
  };
  const env = nativeEnvironment(inputs({ experiments: 'passing.experiment.yml' }), source, root, '');
  return { root, project, output, engine, env };
}

async function files(directory: string, prefix = ''): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...await files(join(directory, entry.name), path));
    else found.push(path);
  }
  return found.sort();
}

describe('experiment run ids', () => {
  it('are stable across attempts and distinct per report and experiment', () => {
    const id = experimentRunId('owner/repo', 7, 'experiments', 'a.experiment.yaml', noSkills);
    expect(id).toMatch(/^[a-f0-9]{32}$/);
    expect(experimentRunId('owner/repo', 7, 'experiments', 'a.experiment.yaml', noSkills)).toBe(id);
    expect(experimentRunId('owner/repo', 7, 'other', 'a.experiment.yaml', noSkills)).not.toBe(id);
    expect(experimentRunId('owner/repo', 8, 'experiments', 'a.experiment.yaml', noSkills)).not.toBe(id);
    expect(experimentRunId('owner/repo', 7, 'experiments', 'a.experiment.yaml', { ...noSkills, revision: 'b'.repeat(40) })).not.toBe(id);
    const skills = (commit: string) => ({ ...noSkills, skillVersions: [{ path: 'b', commit: 'x' }, { path: 'a', commit }] });
    expect(experimentRunId('owner/repo', 7, 'experiments', 'a.experiment.yaml', skills('1'))).not.toBe(experimentRunId('owner/repo', 7, 'experiments', 'a.experiment.yaml', skills('2')));
    expect(experimentRunId('owner/repo', 7, 'experiments', 'a.experiment.yaml', skills('1')))
      .toBe(experimentRunId('owner/repo', 7, 'experiments', 'a.experiment.yaml', { ...noSkills, skillVersions: [...skills('1').skillVersions].reverse() }));
  });
});

describe('shard projection', () => {
  it.each(['{', 'null', '{}', '{"evals":[{}]}', '{"evals":[{"stimuli":[{}]}]}'])('rejects malformed plans: %s', async text => {
    const { project, output } = await workspace();
    await writeFile(join(project, 'plan-snapshot.json'), text);
    await expect(stageShard(project, output)).rejects.toThrow(/native-experiment-(plan-invalid|results-malformed)/);
  });

  it('keeps native identity and thresholds without fingerprinting omitted plan content', async () => {
    const { project, output } = await workspace();
    await writeFile(join(project, 'shard-manifest.json'), '{}');
    const evaluation = { threshold: 0.75, stimuli: [] };
    for (const value of ['one', 'two']) {
      await writeFile(join(project, 'plan-snapshot.json'), JSON.stringify({
        planDigest: 'native', evals: [{ ...evaluation, failure: `private-failure-${value}` }], diagnostics: [{ message: value }],
      }));
      const staged = join(output, value);
      await stageShard(project, staged);
      expect(JSON.parse(await readFile(join(staged, 'plan-snapshot.json'), 'utf8'))).toEqual({
        planDigest: 'native', evals: [{ ...evaluation, failure: 'redacted' }], diagnostics: [],
      });
    }
  });

  it.each(['results.jsonl', 'run-summary.jsonl'])('rejects a non-object record in %s', async file => {
    const { project, output } = await workspace();
    await writeFile(join(project, 'plan-snapshot.json'), '{"evals":[]}');
    await writeFile(join(project, 'shard-manifest.json'), '{}');
    const variant = join(project, 'control');
    await mkdir(variant);
    await writeFile(join(variant, 'results.jsonl'), '');
    await writeFile(join(variant, 'run-summary.jsonl'), '');
    await writeFile(join(variant, file), '["private"]');
    await expect(stageShard(project, output)).rejects.toThrow('native-experiment-results-malformed');
  });
});

describe('real Vally experiments, built-in mock executor, no models', () => {
  it.each([
    ['ungraded', 'passed'], ['skipped', 'not-run'], ['grader-error', 'error'], ['advisory', 'passed'],
  ])('preserves %s outcomes across staging and native merge', async (kind, outcome) => {
    const { project, output, engine, env } = await fixture();
    const experiments = 'passing.experiment.yml';
    const target = join(project, 'pass.eval.yaml');
    if (kind === 'advisory') {
      const source = await readFile(join(project, 'fail.eval.yaml'), 'utf8');
      await writeFile(target, source.replace('intentionally-absent', 'hello').replace('name: check-greeting', 'must_pass: false'));
    } else await cp(join(project, `${kind}.eval.yaml`), target);
    const direct = await runExperiments(inputs({ experiments }), engine, project, output, env);
    expect(direct.result.outcome).toBe(outcome);
    const runId = experimentRunId('owner/repo', 1, 'experiments', experiments, noSkills);
    const shard = await runExperiments(inputs({ experiments, 'experiment-shard': '1/1' }), engine, project, output, env,
      { index: 1, total: 1, runId });
    if (kind === 'grader-error') {
      expect(shard.result).toMatchObject({ outcome: 'error', code: 'native-process-failed' });
      expect(shard.shard).toBeUndefined();
      return;
    }
    const staged = join(output, 'staged');
    await stageShard(shard.shard!.directory, staged);
    const merged = await mergeExperiment(engine, project, output, env, experiments, runId, [staged]);
    if (kind === 'skipped') {
      // Vally 0.22 omits skipped stimuli from planned keys but includes them in the shard.
      const raw = await mergeExperiment(engine, project, output, env, experiments, runId, [shard.shard!.directory]);
      expect(shard.result).toMatchObject({ outcome: 'not-run', executed: 0 });
      expect(raw.result.outcome).toBe('error');
      expect(merged.result).toMatchObject({ outcome: 'error', code: raw.result.code });
      return;
    }
    expect(merged.result).toMatchObject({ outcome, code: direct.result.code, executed: direct.result.executed });
    expect(merged.result.groups?.map(({ passed, skipped, trials }) => ({ passed, skipped, trials })))
      .toEqual(direct.result.groups?.map(({ passed, skipped, trials }) => ({ passed, skipped, trials })));
  }, TIMEOUT_MS);

  it('reports a passing unsharded experiment per variant from native artifacts', async () => {
    const { project, output, engine, env } = await fixture();
    const actual = await runExperiments(inputs({ experiments: 'passing.experiment.yml', workers: '2' }), engine, project, output, env);
    expect(actual.result).toMatchObject({ outcome: 'passed', completeness: 'complete', code: 'native-verdict-passed', executed: 3, passed: 2, failed: 0 });
    expect(actual.result.groups?.map((group) => group.name)).toEqual([
      'passing · control · deterministic-pass', 'passing · treatment · deterministic-pass',
    ]);
    expect(actual.shard).toBeUndefined();
  }, TIMEOUT_MS);

  it('fails on a failing native verdict even though grading failures are not process errors', async () => {
    const { project, output, engine, env } = await fixture();
    const actual = await runExperiments(inputs({ experiments: 'mixed.experiment.yaml\npassing.experiment.yml' }), engine, project, output, env);
    expect(actual.result).toMatchObject({ outcome: 'failed', code: 'native-verdict-failed', passed: 4, failed: 2 });
    expect(actual.result.groups).toHaveLength(6);
  }, TIMEOUT_MS);

  it('runs shards, stages only allowlisted files, and merges them into the unsharded verdict', async () => {
    const { project, output, engine, env } = await fixture();
    const runId = experimentRunId('owner/repo', 1, 'experiments', 'mixed.experiment.yaml', noSkills);
    const staged: string[] = [];
    for (const index of [1, 2]) {
      const shard = await runExperiments(inputs({ experiments: 'mixed.experiment.yaml', 'experiment-shard': `${index}/2` }),
        engine, project, output, env, { index, total: 2, runId });
      expect(shard.result).toMatchObject({ outcome: 'not-run', completeness: 'partial', code: 'native-experiment-shard-complete' });
      expect(shard.shard?.trials).toBe(shard.result.executed);
      for (const variant of ['control', 'treatment']) {
        const path = join(shard.shard!.directory, variant, 'results.jsonl');
        const rows = (await readFile(path, 'utf8')).split('\n').filter(Boolean).map(line => {
          const row = JSON.parse(line) as {
            trajectory: { stimulus: { prompt: string }; output: string; events: { result: string }[] };
            gradeResult: { details: Record<string, unknown>[] };
          };
          row.trajectory.stimulus.prompt = 'private-prompt';
          row.trajectory.output = 'private-model';
          row.trajectory.events = [{ result: 'private-tool' }];
          Object.assign(row.gradeResult.details[0]!, {
            name: 'private-generated', label: 'private-label', evidence: 'private-evidence',
          });
          return JSON.stringify(row);
        });
        await writeFile(path, rows.join('\n'));
      }
      const destination = join(output, `staged-${index}`);
      const stagedFiles = await stageShard(shard.shard!.directory, destination);
      const unpacked = join(output, `unpacked-${index}`);
      const bundle = await readFile(await packShard(destination, stagedFiles), 'utf8');
      expect(bundle).not.toMatch(/private-|intentionally-absent|another-absent-value/);
      expect(bundle).not.toContain('project with spaces');
      expect(bundle).not.toContain('evals experiment ');
      await unpackShard(bundle, unpacked);
      expect(await files(unpacked)).toEqual([
        'control/results.jsonl', 'control/run-summary.jsonl', 'plan-snapshot.json', 'shard-manifest.json',
        'treatment/results.jsonl', 'treatment/run-summary.jsonl',
      ]);
      for (const variant of ['control', 'treatment']) {
        const records = (await readFile(join(destination, variant, 'results.jsonl'), 'utf8')).trim().split('\n')
          .map((line) => JSON.parse(line) as Record<string, { output?: string; evidence?: string } | undefined>);
        for (const record of records) {
          expect(record).not.toHaveProperty('workspacePath');
          if (record.trajectory) expect(record.trajectory.output).toBe('');
          if (record.gradeResult?.evidence !== undefined) expect(record.gradeResult.evidence).toBe('');
        }
      }
      staged.push(unpacked);
    }
    const merged = await mergeExperiment(engine, project, output, env, 'mixed.experiment.yaml', runId, staged);
    expect(merged.result).toMatchObject({ outcome: 'failed', code: 'native-verdict-failed', executed: 6, passed: 2, failed: 2 });
    expect(JSON.stringify(merged.result)).not.toMatch(/private-|intentionally-absent|another-absent-value/);
    expect(merged.result.groups?.flatMap(group => group.failures ?? []).filter(row => row.grader === 'check-greeting'))
      .toEqual([{ stimulus: 'greeting', grader: 'check-greeting', trials: [1] },
        { stimulus: 'greeting', grader: 'check-greeting', trials: [1, 2] }]);

    const missing = await mergeExperiment(engine, project, output, env, 'mixed.experiment.yaml', runId, staged.slice(0, 1));
    expect(missing.result.outcome).toBe('error');
    const otherRun = await mergeExperiment(engine, project, output, env, 'mixed.experiment.yaml', 'f'.repeat(32), staged);
    expect(otherRun.result).toMatchObject({ outcome: 'error', code: 'native-experiment-run-id-mismatch' });
  }, TIMEOUT_MS);

  it('merges a passing sharded experiment', async () => {
    const { project, output, engine, env } = await fixture();
    const runId = experimentRunId('owner/repo', 1, 'experiments', 'passing.experiment.yml', noSkills);
    const staged: string[] = [];
    for (const index of [1, 2]) {
      const shard = await runExperiments(inputs({ experiments: 'passing.experiment.yml', 'experiment-shard': `${index}/2` }),
        engine, project, output, env, { index, total: 2, runId });
      staged.push(shard.shard!.directory);
    }
    const merged = await mergeExperiment(engine, project, output, env, 'passing.experiment.yml', runId, staged);
    expect(merged.result).toMatchObject({ outcome: 'passed', completeness: 'complete', executed: 3, passed: 2 });
  }, TIMEOUT_MS);

  it('rejects incomplete manifests, missing variants and shard key mismatches instead of passing', async () => {
    const { project, output, engine, env } = await fixture();
    const runId = experimentRunId('owner/repo', 1, 'experiments', 'passing.experiment.yml', noSkills);
    const shard = await runExperiments(inputs({ experiments: 'passing.experiment.yml', 'experiment-shard': '1/1' }),
      engine, project, output, env, { index: 1, total: 1, runId });
    const pristine = join(output, 'pristine');
    await stageShard(shard.shard!.directory, pristine);
    const variant = async (mutate: (directory: string) => Promise<void>) => {
      const copy = join(output, `mutated-${Math.random().toString(16).slice(2)}`);
      await cp(pristine, copy, { recursive: true });
      await mutate(copy);
      return (await mergeExperiment(engine, project, output, env, 'passing.experiment.yml', runId, [copy])).result;
    };
    expect((await mergeExperiment(engine, project, output, env, 'passing.experiment.yml', runId, [pristine])).result.outcome).toBe('passed');
    expect((await variant(async (copy) => {
      const path = join(copy, 'shard-manifest.json');
      const manifest = JSON.parse(await readFile(path, 'utf8')) as { shard: { status: string } };
      manifest.shard.status = 'partial';
      await writeFile(path, JSON.stringify(manifest));
    })).outcome).toBe('error');
    expect((await variant(async (copy) => rm(join(copy, 'treatment'), { recursive: true }))).outcome).toBe('error');
    expect((await variant(async (copy) => {
      const path = join(copy, 'control', 'results.jsonl');
      await writeFile(path, (await readFile(path, 'utf8')).split('\n').slice(1).join('\n'));
    })).outcome).toBe('error');
  }, TIMEOUT_MS);

  it('reports a missing experiment as a process error, never a pass', async () => {
    const { project, output, engine, env } = await fixture();
    const actual = await runExperiments(inputs({ experiments: 'missing.experiment.yaml' }), engine, project, output, env);
    expect(actual.result).toMatchObject({ outcome: 'error', code: 'native-process-failed' });
  }, TIMEOUT_MS);
});
