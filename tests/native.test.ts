import { afterEach, describe, expect, it, vi } from 'vitest';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import {
  callerTelemetryEnvironment, invokeVally, isTelemetryOptedOut, nativeArguments, nativeEnvironment,
  parseNativeEvidence, runNative, sanitizeCallerVersion, sanitizeCorrelationId,
} from '../src/native.js';
import { parseInputs } from '../src/inputs.js';
import { parseStructuredReport, structuredReport, type Report } from '../src/reporting.js';
import { sha256, type EngineIdentity } from '../src/tooling.js';
import { inertEnvironment } from '../src/policy.js';

const directories: string[] = [];
const NATIVE_TEST_TIMEOUT_MS = 90_000;
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });
async function temporary() {
  const directory = await mkdtemp(join(tmpdir(), 'evals native ')); directories.push(directory); return directory;
}
const inputs = (overrides: Record<string, string> = {}) => parseInputs((key) => ({
  command: 'run', 'working-directory': '.', 'eval-paths': 'pass.eval.yaml', ...overrides,
})[key] ?? '');
const telemetryControls = ['VALLY_TELEMETRY_OPTOUT', 'DO_NOT_TRACK', 'OTEL_SDK_DISABLED'] as const;
const callerTelemetryKeys = [
  'VALLY_TELEMETRY_CALLER', 'VALLY_TELEMETRY_CALLER_VERSION',
  'VALLY_TELEMETRY_CALLER_HOST', 'VALLY_TELEMETRY_CALLER_SURFACE',
  'VALLY_TELEMETRY_CORRELATION_ID',
] as const;
const uuidV4Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const telemetryCases: NodeJS.ProcessEnv[] = [
  {},
  ...telemetryControls.flatMap((name) => ['1', '0', 'true', 'false', ''].map((value) => ({ [name]: value }))),
  { VALLY_TELEMETRY_OPTOUT: 'yes' },
  { VALLY_TELEMETRY_OPTOUT: '1', DO_NOT_TRACK: '1', OTEL_SDK_DISABLED: 'true' },
  { VALLY_TELEMETRY_OPTOUT: '0', DO_NOT_TRACK: '', OTEL_SDK_DISABLED: 'false' },
];

describe('direct CLI translation', () => {
  it('passes explicit argv without shell interpolation and preserves native override semantics', () => {
    const parsed = inputs({
      'eval-paths': ' path with spaces.yaml \nsecond.yaml', tags: 'cost=free\nflaky!=yes',
      model: 'one,two', runs: '3', workers: '4', timeout: '60', 'max-retries': '0',
    });
    const [args] = nativeArguments(parsed, resolve('project'), resolve('output'), 'run-id');
    expect(args).toContain('--require-pass');
    expect(args).toContain(`--eval-spec=${resolve('project', ' path with spaces.yaml ')}`);
    expect(args).toContain('--tag=flaky!=yes');
    expect(args).toContain('--model=one,two');
    expect(args).toContain('--timeout=60s');
    expect(args).toContain('--max-retries=0');
    expect(nativeArguments(inputs({ 'eval-paths': '', suite: '--danger' }), '.', '.', 'id')[0]).toContain('--suite=--danger');
    expect(nativeArguments(inputs({ command: 'lint', 'eval-paths': 'one.yaml\ntwo.yaml', suite: 'smoke', tags: 'cost=free' }), '.', '.', 'id'))
      .toEqual([['lint', `--eval-spec=${resolve('.')}`]]);
    expect(nativeArguments(inputs(), '.', '.', 'id')[0]).not.toContain('--workers=1');
  });
  it('keeps adversarial native selectors as single argv values without shell execution', async () => {
    const root = await temporary();
    const captured = join(root, 'argv.json');
    const marker = join(root, 'shell-marker');
    const entry = join(root, 'capture.cjs');
    await writeFile(entry, [
      "require('node:fs').writeFileSync(process.env.ARGV_FILE, JSON.stringify(process.argv.slice(2)));",
      "setTimeout(() => {}, 10);",
    ].join('\n'));
    const parsed = inputs({
      'eval-paths': 'eval path;echo path.yaml',
      tags: `cost=free,low\nflaky!=yes;touch ${marker}`,
    });
    const args = nativeArguments(parsed, root, root, 'run-id')[0]!;
    expect(args).toContain('--tag=cost=free,low');
    expect(args).toContain(`--tag=flaky!=yes;touch ${marker}`);
    expect(args).toContain(`--eval-spec=${resolve(root, 'eval path;echo path.yaml')}`);
    const result = await invokeVally(
      { entry, version: 'synthetic', integrity: '', sha256: '', dependencySha256: '', lockSha256: '' },
      args, root, { ARGV_FILE: captured }, root,
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(await readFile(captured, 'utf8'))).toEqual(args);
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('refuses unsupported native plan/lint and selection combinations, never replacing them with a run', () => {
    for (const values of [
      { command: 'plan' },
      { command: 'lint', runs: '2' }, { suite: 'smoke' },
    ]) expect(() => nativeArguments(inputs(values), '.', '.', 'id')).toThrow();
  });
  it.each(['run', 'lint'])('preserves Vally defaults and exact caller telemetry controls for %s', (command) => {
    for (const controls of telemetryCases) {
      const source = {
        ...controls, PATH: '/bin', HOME: '/caller-home', COPILOT_GITHUB_TOKEN: 'model',
        GITHUB_TOKEN: 'report', GH_TOKEN: 'gh', ACTIONS_RUNTIME_TOKEN: 'artifact', NODE_OPTIONS: 'unsafe',
        GITHUB_ACTION_REF: 'v0.2.3', GITHUB_REPOSITORY: 'example-org/sample-repo', GITHUB_ACTOR: 'sample-actor',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://untrusted.invalid', OTEL_EXPORTER_OTLP_HEADERS: 'private-header',
      };
      const original = { ...source };
      const env = nativeEnvironment(inputs({ command }), source, '/isolated-home', 'report');
      for (const name of telemetryControls) {
        if (controls[name] === undefined) expect(env).not.toHaveProperty(name);
        else expect(env).toHaveProperty(name, controls[name]);
      }
      if (isTelemetryOptedOut(controls)) {
        for (const name of callerTelemetryKeys) expect(env).not.toHaveProperty(name);
      } else {
        expect(env).toMatchObject({
          VALLY_TELEMETRY_CALLER: 'evals-action',
          VALLY_TELEMETRY_CALLER_VERSION: '0.2.3',
          VALLY_TELEMETRY_CALLER_HOST: 'github-actions',
          VALLY_TELEMETRY_CALLER_SURFACE: 'cli',
        });
        expect(env.VALLY_TELEMETRY_CORRELATION_ID).toMatch(uuidV4Pattern);
      }
      expect(env.HOME).toBe('/isolated-home');
      for (const name of [
        'COPILOT_GITHUB_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN', 'ACTIONS_RUNTIME_TOKEN', 'NODE_OPTIONS',
        'GITHUB_ACTION_REF', 'GITHUB_REPOSITORY', 'GITHUB_ACTOR',
        'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_HEADERS',
      ]) expect(env).not.toHaveProperty(name);
      expect(JSON.stringify(env)).not.toMatch(/example-org|sample-repo|sample-actor/);
      expect(source).toEqual(original);
    }
  });
  it('sanitizes action semver, validates correlation UUIDs, and enforces opt-out semantics', () => {
    for (const [raw, expected] of [
      ['0.2.3', '0.2.3'],
      ['v0.2.3', '0.2.3'],
      ['refs/tags/v0.2.3', '0.2.3'],
      ['refs/tags/0.2.3', '0.2.3'],
      ['v1.2.3-rc.1', '1.2.3-rc.1'],
      [' 0.2.3-alpha.0.beta-1 ', '0.2.3-alpha.0.beta-1'],
      [`1.2.3-${'a'.repeat(26)}`, `1.2.3-${'a'.repeat(26)}`],
    ] as const) {
      expect(sanitizeCallerVersion(raw)).toBe(expected);
    }
    for (const invalid of [
      undefined, '', '   ', 'v0', 'main', 'a'.repeat(40), 'refs/heads/v0.2.3',
      'v0.2.3+build.1', '0.2.3-rc.1+sha.123', `1.2.3-${'a'.repeat(27)}`,
      '01.2.3', '1.2.3-', '1.2.3-a..b', '1.2.3-01', 'vv0.2.3',
    ]) {
      expect(sanitizeCallerVersion(invalid)).toBeUndefined();
    }

    const explicitUpper = '550E8400-E29B-41D4-A716-446655440000';
    const explicitLower = explicitUpper.toLowerCase();
    expect(sanitizeCorrelationId(` ${explicitUpper} `)).toBe(explicitLower);
    for (const invalid of [
      undefined, '', 'not-a-uuid', 'example-org/sample-repo',
      '550e8400-e29b-11d4-a716-446655440000', // v1, not v4
      '550e8400-e29b-41d4-0716-446655440000', // non-RFC-9562 variant
    ]) {
      expect(sanitizeCorrelationId(invalid)).toBeUndefined();
    }

    for (const env of [
      { DO_NOT_TRACK: '1' }, { DO_NOT_TRACK: 'true' }, { DO_NOT_TRACK: ' TRUE ' },
      { VALLY_TELEMETRY_OPTOUT: '1' }, { VALLY_TELEMETRY_OPTOUT: 'true' }, { VALLY_TELEMETRY_OPTOUT: 'yes' }, { VALLY_TELEMETRY_OPTOUT: ' Yes ' },
      { OTEL_SDK_DISABLED: 'true' }, { OTEL_SDK_DISABLED: ' TRUE ' },
    ]) {
      expect(isTelemetryOptedOut(env)).toBe(true);
      expect(callerTelemetryEnvironment({
        ...env, GITHUB_ACTION_REF: 'v0.2.3', VALLY_TELEMETRY_CORRELATION_ID: explicitLower,
      })).toEqual({});
    }
    for (const env of [
      {}, { DO_NOT_TRACK: '0' }, { DO_NOT_TRACK: 'false' }, { DO_NOT_TRACK: 'yes' }, { DO_NOT_TRACK: '' },
      { VALLY_TELEMETRY_OPTOUT: '0' }, { VALLY_TELEMETRY_OPTOUT: 'false' }, { VALLY_TELEMETRY_OPTOUT: 'no' }, { VALLY_TELEMETRY_OPTOUT: '' },
      { OTEL_SDK_DISABLED: '1' }, { OTEL_SDK_DISABLED: '0' }, { OTEL_SDK_DISABLED: 'false' }, { OTEL_SDK_DISABLED: '' },
    ]) {
      expect(isTelemetryOptedOut(env)).toBe(false);
    }

    const first = callerTelemetryEnvironment({});
    const second = callerTelemetryEnvironment({ GITHUB_ACTION_REF: 'v0' });
    expect(first).not.toHaveProperty('VALLY_TELEMETRY_CALLER_VERSION');
    expect(second).not.toHaveProperty('VALLY_TELEMETRY_CALLER_VERSION');
    expect(first.VALLY_TELEMETRY_CORRELATION_ID).toMatch(uuidV4Pattern);
    expect(second.VALLY_TELEMETRY_CORRELATION_ID).toMatch(uuidV4Pattern);
    expect(first.VALLY_TELEMETRY_CORRELATION_ID).not.toBe(second.VALLY_TELEMETRY_CORRELATION_ID);

    const preserved = callerTelemetryEnvironment({ VALLY_TELEMETRY_CORRELATION_ID: explicitUpper }, '11111111-1111-4111-8111-111111111111');
    expect(preserved.VALLY_TELEMETRY_CORRELATION_ID).toBe(explicitLower);

    const replaced = callerTelemetryEnvironment({ VALLY_TELEMETRY_CORRELATION_ID: 'example-org/sample-repo' });
    expect(replaced.VALLY_TELEMETRY_CORRELATION_ID).toMatch(uuidV4Pattern);
    expect(replaced.VALLY_TELEMETRY_CORRELATION_ID).not.toContain('example-org');

    for (const name of [...callerTelemetryKeys, ...telemetryControls]) {
      expect(() => nativeEnvironment(inputs({ 'credential-env': name }), { [name]: 'override' }, '/home', 'report')).toThrow(/protected-credential/);
    }
  });
  it('separates model credentials from installation, preview, reporting and process injection', () => {
    const source = { COPILOT_GITHUB_TOKEN: 'model', OPENAI_API_KEY: 'byok', GITHUB_TOKEN: 'report', ACTIONS_RUNTIME_TOKEN: 'artifact', PATH: '/bin', NODE_OPTIONS: 'unsafe' };
    const unlisted = nativeEnvironment(inputs(), source, '/home', 'report');
    for (const name of ['COPILOT_GITHUB_TOKEN', 'OPENAI_API_KEY', 'GITHUB_TOKEN', 'ACTIONS_RUNTIME_TOKEN', 'NODE_OPTIONS']) {
      expect(unlisted).not.toHaveProperty(name);
    }
    const byok = nativeEnvironment(inputs({ 'credential-env': 'OPENAI_API_KEY' }), source, '/home', 'report');
    expect(byok).toHaveProperty('OPENAI_API_KEY', 'byok');
    expect(byok).not.toHaveProperty('COPILOT_GITHUB_TOKEN');
    expect(nativeEnvironment(inputs({ 'credential-env': 'COPILOT_GITHUB_TOKEN' }), source, '/home', 'report'))
      .toHaveProperty('COPILOT_GITHUB_TOKEN', 'model');
    for (const command of ['lint', 'plan']) {
      const preview = nativeEnvironment(inputs({ command, 'credential-env': 'COPILOT_GITHUB_TOKEN\nOPENAI_API_KEY' }), source, '/home', 'report');
      expect(preview).not.toHaveProperty('COPILOT_GITHUB_TOKEN');
      expect(preview).not.toHaveProperty('OPENAI_API_KEY');
    }
    for (const name of ['GITHUB_TOKEN', 'NODE_OPTIONS', 'LD_PRELOAD', 'BASH_ENV', 'bad-name']) {
      expect(() => nativeEnvironment(inputs({ 'credential-env': name }), source, '/home', 'report')).toThrow();
    }
    expect(() => nativeEnvironment(inputs({ 'credential-env': 'COPILOT_GITHUB_TOKEN' }), { COPILOT_GITHUB_TOKEN: 'report' }, '/home', 'report'))
      .toThrow(/reporting-token/);
  });
  it('allows explicit workflow-token authentication only through the Copilot environment alias', () => {
    const token = 'synthetic-actions-token';
    const source = {
      GITHUB_TOKEN: token, COPILOT_GITHUB_TOKEN: token, OPENAI_API_KEY: token,
      GH_TOKEN: 'separate-gh-token', ACTIONS_RUNTIME_TOKEN: 'artifact-token', PATH: '/bin',
    };
    const selected = inputs({ 'credential-env': 'COPILOT_GITHUB_TOKEN' });
    const env = nativeEnvironment(selected, source, '/isolated-home', '');
    expect(env.COPILOT_GITHUB_TOKEN).toBe(token);
    for (const name of ['GITHUB_TOKEN', 'GH_TOKEN', 'ACTIONS_RUNTIME_TOKEN', 'GITHUB_COPILOT_API_TOKEN']) {
      expect(env).not.toHaveProperty(name);
    }
    expect(nativeEnvironment(inputs(), source, '/isolated-home', '')).not.toHaveProperty('COPILOT_GITHUB_TOKEN');
    for (const command of ['lint', 'plan']) {
      expect(nativeEnvironment(inputs({ command, 'credential-env': 'COPILOT_GITHUB_TOKEN' }), source, '/isolated-home', ''))
        .not.toHaveProperty('COPILOT_GITHUB_TOKEN');
    }
    expect(() => nativeEnvironment(selected, source, '/isolated-home', token)).toThrow(/reporting-token/);
    expect(() => nativeEnvironment(inputs({ 'credential-env': 'OPENAI_API_KEY' }), source, '/isolated-home', '')).toThrow(/reporting-token/);
    expect(() => nativeEnvironment(selected, { ...source, COPILOT_GITHUB_TOKEN: source.ACTIONS_RUNTIME_TOKEN }, '/isolated-home', '')).toThrow(/reporting-token/);
    expect(() => nativeEnvironment(selected, { ...source, COPILOT_GITHUB_TOKEN: source.GH_TOKEN }, '/isolated-home', '')).toThrow(/reporting-token/);
  });
  it('maps the dedicated Copilot token input into the environment path with no ambient fallback', () => {
    const token = 'synthetic-input-token';
    const selected = inputs();
    const env = nativeEnvironment(selected, { GITHUB_TOKEN: token, PATH: '/bin' }, '/home', '', token);
    expect(env.COPILOT_GITHUB_TOKEN).toBe(token);
    expect(env).not.toHaveProperty('GITHUB_TOKEN');
    expect(nativeEnvironment(selected, { GITHUB_TOKEN: token, PATH: '/bin' }, '/home', '')).not.toHaveProperty('COPILOT_GITHUB_TOKEN');
    expect(() => nativeEnvironment(inputs({ 'credential-env': 'COPILOT_GITHUB_TOKEN' }), { PATH: '/bin' }, '/home', '', token))
      .toThrow(/cannot-combine/);
    expect(() => nativeEnvironment(selected, { PATH: '/bin' }, '/home', token, token)).toThrow(/reporting-token/);
    expect(() => nativeEnvironment(selected, { GH_TOKEN: token, PATH: '/bin' }, '/home', '', token)).toThrow(/reporting-token/);
    expect(() => nativeEnvironment(selected, { ACTIONS_RUNTIME_TOKEN: token, PATH: '/bin' }, '/home', '', token)).toThrow(/reporting-token/);
    for (const command of ['lint', 'plan']) {
      expect(nativeEnvironment(inputs({ command }), { PATH: '/bin' }, '/home', '', token)).not.toHaveProperty('COPILOT_GITHUB_TOKEN');
    }
  });
  it('transports a workflow token through the child environment, never argv or the version check', async () => {
    const root = await temporary();
    const entry = join(root, 'auth-control.cjs');
    const token = 'synthetic-workflow-token';
    await writeFile(entry, [
      "const assert = require('node:assert/strict');",
      "assert.ok(!JSON.stringify(process.argv).includes('synthetic-workflow-token'));",
      "for (const name of ['GITHUB_TOKEN', 'GH_TOKEN', 'ACTIONS_RUNTIME_TOKEN', 'GITHUB_COPILOT_API_TOKEN']) assert.equal(process.env[name], undefined);",
      "if (process.argv[2] === '--version') {",
      "  assert.equal(process.env.COPILOT_GITHUB_TOKEN, undefined); console.log('0.19.0');",
      "} else {",
      "  assert.equal(process.env.COPILOT_GITHUB_TOKEN, 'synthetic-workflow-token');",
      "  const runId = process.argv.find(arg => arg.startsWith('--run-id=')).slice('--run-id='.length);",
      "  console.log(JSON.stringify({type: 'run-summary', runId, passed: true, hadExecutionErrors: false, evals: []}));",
      "}",
    ].join('\n'));
    const engine: EngineIdentity = { entry, version: '0.19.0', integrity: 'synthetic', sha256: sha256(await readFile(entry)), dependencySha256: '', lockSha256: '' };
    const selected = inputs({ 'credential-env': 'COPILOT_GITHUB_TOKEN' });
    const env = nativeEnvironment(selected, { ...inertEnvironment(process.env), COPILOT_GITHUB_TOKEN: token, GITHUB_TOKEN: token }, root, '');
    const actual = await runNative(selected, engine, root, root, env);
    expect(actual.result).toMatchObject({ outcome: 'not-run', code: 'native-empty-selection' });
    for (const path of actual.files) expect(await readFile(path, 'utf8')).not.toContain(token);
  });
  it.each(['run', 'lint'])('transports caller telemetry settings through --version and %s without forced opt-outs', async (command) => {
    for (const controls of [telemetryCases[0]!, ...telemetryCases.slice(-2)]) {
      const optedOut = isTelemetryOptedOut(controls);
      const root = await temporary();
      const entry = join(root, 'telemetry-control.cjs');
      await writeFile(entry, [
        "const assert = require('node:assert/strict');",
        `const expected = ${JSON.stringify(controls)};`,
        `const optedOut = ${JSON.stringify(optedOut)};`,
        `for (const name of ${JSON.stringify(telemetryControls)}) assert.equal(process.env[name], expected[name]);`,
        "if (optedOut) {",
        `  for (const name of ${JSON.stringify(callerTelemetryKeys)}) assert.equal(process.env[name], undefined);`,
        "} else {",
        "  assert.equal(process.env.VALLY_TELEMETRY_CALLER, 'evals-action');",
        "  assert.equal(process.env.VALLY_TELEMETRY_CALLER_VERSION, '0.2.3');",
        "  assert.equal(process.env.VALLY_TELEMETRY_CALLER_HOST, 'github-actions');",
        "  assert.equal(process.env.VALLY_TELEMETRY_CALLER_SURFACE, 'cli');",
        `  assert.match(process.env.VALLY_TELEMETRY_CORRELATION_ID, ${uuidV4Pattern.toString()});`,
        "}",
        "for (const name of ['GITHUB_TOKEN', 'GH_TOKEN', 'ACTIONS_RUNTIME_TOKEN', 'NODE_OPTIONS', 'OTEL_EXPORTER_OTLP_HEADERS', 'GITHUB_ACTION_REF']) assert.equal(process.env[name], undefined);",
        "assert.ok(!JSON.stringify(process.argv).includes('synthetic-model-token'));",
        "if (process.argv[2] === '--version') {",
        "  assert.equal(process.env.COPILOT_GITHUB_TOKEN, undefined); console.log('0.19.0');",
        "} else if (process.argv[2] === 'lint') {",
        "  assert.equal(process.env.COPILOT_GITHUB_TOKEN, undefined);",
        "} else {",
        "  assert.equal(process.env.COPILOT_GITHUB_TOKEN, 'synthetic-model-token');",
        "  const runId = process.argv.find(arg => arg.startsWith('--run-id=')).slice('--run-id='.length);",
        "  console.log(JSON.stringify({type: 'run-summary', runId, passed: true, hadExecutionErrors: false, evals: []}));",
        "}",
      ].join('\n'));
      const engine: EngineIdentity = { entry, version: '0.19.0', integrity: 'synthetic', sha256: sha256(await readFile(entry)), dependencySha256: '', lockSha256: '' };
      const selected = inputs({ command, 'credential-env': 'COPILOT_GITHUB_TOKEN' });
      const env = nativeEnvironment(selected, {
        ...inertEnvironment(process.env), ...Object.fromEntries(telemetryControls.map((name) => [name, undefined])),
        ...controls, GITHUB_ACTION_REF: 'v0.2.3', COPILOT_GITHUB_TOKEN: 'synthetic-model-token', GITHUB_TOKEN: 'synthetic-report-token',
        NODE_OPTIONS: 'unsafe', OTEL_EXPORTER_OTLP_HEADERS: 'private-header',
      }, root, 'synthetic-report-token');
      const original = { ...env };
      const actual = await runNative(selected, engine, root, root, env);
      expect(actual.result.outcome).toBe(command === 'run' ? 'not-run' : 'validated');
      expect(env).toEqual(original);
    }
  });
});

function evidence(passed = true) {
  const trial = { type: 'trial-result', runId: 'id', itemId: 'item', evalFilePath: '/private/eval.yaml', variant: 'default', stimulus: 'case', status: 'success', gradeResult: { passed, score: passed ? 1 : 0 }, trajectory: { id: 'trajectory', output: 'private prompt' } };
  const summary = { type: 'run-summary', runId: 'id', passed, hadExecutionErrors: false, evals: [{ evalFilePath: trial.evalFilePath, variant: 'default', passed, scoringApplied: false, stimuliRun: 1, stimuliTotal: 1 }] };
  return { trial, summary, text: [trial, summary].map((row) => JSON.stringify(row)).join('\n') };
}

describe('native evidence projection', () => {
  it('uses the native verdict, including a failed verdict with process exit zero', () => {
    expect(parseNativeEvidence(evidence().text, 'id', 0)).toMatchObject({ outcome: 'passed', executed: 1, passed: 1, failed: 0 });
    expect(parseNativeEvidence(evidence(false).text, 'id', 0)).toMatchObject({ outcome: 'failed', failed: 1 });
    expect(parseNativeEvidence(evidence().text, 'id', 1)).toMatchObject({ outcome: 'error', code: 'native-process-failed' });
    expect(JSON.stringify(parseNativeEvidence(evidence().text, 'id', 0))).not.toMatch(/private|prompt/);
  });
  it('limits failed checks and repeated trials and skips unavailable or passing details', () => {
    const { trial, summary } = evidence(false);
    const details = Array.from({ length: 52 }, () => ({
      graderType: 'check', name: 'private expected answer', passed: false, score: 0,
    }));
    const rows = Array.from({ length: 22 }, (_, trialIndex) => ({
      ...trial, trialIndex, itemId: String(trialIndex), gradeResult: { ...trial.gradeResult, details },
    }));
    const result = parseNativeEvidence([...rows, summary].map(row => JSON.stringify(row)).join('\n'), 'id', 1);
    const group = result.groups![0]!;
    expect(group.failures).toHaveLength(50);
    expect(group.omittedFailures).toBe(2);
    expect(group.failures![0]).toEqual({ stimulus: 'case', grader: 'check (1)',
      trials: Array.from({ length: 20 }, (_, i) => i + 1), omitted: 2 });
    expect(group.failures!.map(row => row.grader)).toContain('check (2)');
    expect(JSON.stringify(result)).not.toContain('private');
    expect(parseNativeEvidence(evidence(false).text, 'id', 1).groups![0]).not.toHaveProperty('failures');
    expect(parseNativeEvidence([rows[0], evidence().summary].map(row => JSON.stringify(row)).join('\n'), 'id', 0)
      .groups![0]).not.toHaveProperty('failures');
  });
  it('projects the real native trial eval name without leaking the eval file path', () => {
    const { trial, summary } = evidence();
    const result = parseNativeEvidence([
      { ...trial, evalName: 'visible-eval' }, summary,
    ].map((row) => JSON.stringify(row)).join('\n'), 'id', 0);
    expect(result.groups?.[0]?.name).toBe('visible-eval');
    expect(JSON.stringify(result)).not.toContain('/private/');
    expect(() => parseNativeEvidence([
      { ...trial, evalName: 'bad\nname' }, summary,
    ].map((row) => JSON.stringify(row)).join('\n'), 'id', 0)).toThrow(/eval-name/);
  });
  it('requires a unique complete terminal summary, identity and count consistency', () => {
    const { trial, summary } = evidence();
    for (const rows of [
      [], [trial], [trial, summary, summary], [summary, trial], [{ ...trial, runId: 'wrong' }, summary],
      [trial, trial, summary], [trial, { ...summary, evals: [] }],
      [trial, { ...summary, evals: [{ ...summary.evals[0], stimuliRun: 2 }] }],
      [trial, { ...summary, evals: [null] }], [{ ...trial, trajectory: null }, summary],
    ]) expect(() => parseNativeEvidence(rows.map((row) => JSON.stringify(row)).join('\n'), 'id', 0)).toThrow();
    expect(() => parseNativeEvidence('not json', 'id', 0)).toThrow(/malformed/);
  });
  it('distinguishes proven empty evidence from errors, without softening native nonzero exits', () => {
    const empty = { ...evidence().summary, evals: [] };
    expect(parseNativeEvidence(JSON.stringify(empty), 'id', 0)).toMatchObject({ outcome: 'not-run', executed: 0 });
    expect(parseNativeEvidence(JSON.stringify(empty), 'id', 1)).toMatchObject({ outcome: 'error' });
    const { trial, summary } = evidence();
    expect(parseNativeEvidence([trial, { ...summary, hadExecutionErrors: true }].map((row) => JSON.stringify(row)).join('\n'), 'id', 1))
      .toMatchObject({ outcome: 'error', category: 'execution' });
  });
  it('accepts explicit null grades and distinguishes nested grader errors from negative verdicts', () => {
    const { trial, summary } = evidence();
    const format = (gradeResult: unknown) => [{ ...trial, gradeResult }, summary].map((row) => JSON.stringify(row)).join('\n');
    expect(parseNativeEvidence(format(null), 'id', 0)).toMatchObject({ outcome: 'passed' });
    expect(parseNativeEvidence(format({
      passed: false, score: 0,
      details: [{ passed: false, score: 0, details: [{ passed: false, score: 0, status: 'error' }] }],
    }), 'id', 1)).toMatchObject({ outcome: 'error', category: 'execution' });
    expect(() => parseNativeEvidence(format({ passed: true, score: 1, details: 'invalid' }), 'id', 0)).toThrow();
  });
  it('extracts overallScore, threshold, turns, durationMs, model, and token usage at the group level without leaking stimulus names', () => {
    const trial1 = {
      type: 'trial-result', runId: 'id', itemId: 'item-1', evalFilePath: '/private/eval.yaml',
      evalName: 'skill-eval', variant: 'default', model: 'gpt-4o', stimulus: 'private-case-alpha', status: 'success',
      durationMs: 120,
      gradeResult: { passed: true, score: 0.95 },
      trajectory: { id: 't1', output: 'ok', metrics: { turnCount: 3, tokenUsage: { inputTokens: 300, outputTokens: 150, totalTokens: 450 } } },
    };
    const trial2 = {
      type: 'trial-result', runId: 'id', itemId: 'item-2', evalFilePath: '/private/eval.yaml',
      evalName: 'skill-eval', variant: 'default', model: 'gpt-4o', stimulus: 'private-case-beta', status: 'success',
      durationMs: 80,
      gradeResult: { passed: false, score: 0.5 },
      trajectory: { id: 't2', output: 'partial', metrics: { turnCount: 2, tokenUsage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 } } },
    };
    const summary = {
      type: 'run-summary', runId: 'id', passed: true, hadExecutionErrors: false,
      evals: [{
        evalFilePath: '/private/eval.yaml', variant: 'default', model: 'gpt-4o', passed: true,
        scoringApplied: true, overallScore: 0.725, threshold: 0.7, stimuliRun: 2, stimuliTotal: 2,
      }],
    };
    const parsed = parseNativeEvidence([trial1, trial2, summary].map((row) => JSON.stringify(row)).join('\n'), 'id', 0);
    expect(parsed).toMatchObject({
      outcome: 'passed',
      executed: 2,
      passed: 1,
      failed: 0,
      turns: 5,
      durationMs: 200,
      tokens: { input: 400, output: 200, total: 600 },
    });
    expect(parsed.groups?.[0]).toMatchObject({
      name: 'skill-eval',
      model: 'gpt-4o',
      passed: true,
      trials: 2,
      overallScore: 0.725,
      threshold: 0.7,
      turns: 5,
      durationMs: 200,
      tokens: { input: 400, output: 200, total: 600 },
    });
    expect(parsed.groups?.[0]).not.toHaveProperty('cases');
    expect(JSON.stringify(parsed)).not.toMatch(/private-case-alpha|private-case-beta/);

    // Partial trial duration, turn, or token coverage omits group/top-level metrics rather than reporting incomplete totals.
    const partialTrial2 = {
      ...trial2,
      durationMs: undefined,
      trajectory: { id: 't2', output: 'partial', metrics: { tokenUsage: { inputTokens: 100, totalTokens: 150 } } },
    };
    const partialParsed = parseNativeEvidence([trial1, partialTrial2, summary].map((row) => JSON.stringify(row)).join('\n'), 'id', 0);
    expect(partialParsed.turns).toBeUndefined();
    expect(partialParsed.groups?.[0]?.turns).toBeUndefined();
    expect(partialParsed.durationMs).toBeUndefined();
    expect(partialParsed.groups?.[0]?.durationMs).toBeUndefined();
    expect(partialParsed.tokens).toEqual({ total: 600 });
    expect(partialParsed.groups?.[0]?.tokens).toEqual({ total: 600 });

    // Skipped (zero-trial) groups omit scoring, duration, and token metrics.
    const skippedTrial = {
      type: 'trial-result', runId: 'id', itemId: 'item-skip', evalFilePath: '/private/skipped.yaml',
      evalName: 'skipped-eval', variant: 'default', stimulus: 'private-skip', status: 'skipped',
    };
    const skippedSummary = {
      type: 'run-summary', runId: 'id', passed: true, hadExecutionErrors: false,
      evals: [{
        evalFilePath: '/private/skipped.yaml', variant: 'default', passed: true,
        scoringApplied: true, overallScore: 1, threshold: 0.8, stimuliRun: 0, stimuliTotal: 1, stimuliSkipped: 1,
      }],
    };
    const skippedParsed = parseNativeEvidence([skippedTrial, skippedSummary].map((row) => JSON.stringify(row)).join('\n'), 'id', 0);
    expect(skippedParsed.groups?.[0]).toMatchObject({ name: 'skipped-eval', trials: 0, skipped: 1 });
    expect(skippedParsed.groups?.[0]?.overallScore).toBeUndefined();
    expect(skippedParsed.groups?.[0]?.threshold).toBeUndefined();
    expect(skippedParsed.groups?.[0]?.durationMs).toBeUndefined();
    expect(skippedParsed.groups?.[0]?.tokens).toBeUndefined();

    expect(() => parseNativeEvidence([
      trial1, trial2, { ...summary, evals: [{ ...summary.evals[0], overallScore: 1.5 }] },
    ].map((row) => JSON.stringify(row)).join('\n'), 'id', 0)).toThrow(/scoring-evidence/);
  });
  it('handles Vally 0.22 must-pass JSONL without overallScore/threshold, with advisory mustPass details, and hadGradingErrors', () => {
    const trial = {
      type: 'trial-result', runId: 'id', itemId: 'item-1', evalFilePath: '/private/eval.yaml',
      evalName: 'must-pass-eval', variant: 'default', model: 'gpt-4o', stimulus: 'case-1', status: 'success',
      durationMs: 95,
      gradeResult: {
        name: 'trajectory-grade', kind: 'code', passed: true, score: 1, evidence: '1/2 graders passed',
        details: [
          { name: 'required-check', kind: 'code', passed: true, score: 1, evidence: 'ok' },
          { name: 'advisory-check', kind: 'code', mustPass: false, passed: false, score: 0, evidence: 'advisory miss' },
        ],
      },
      trajectory: { id: 't1', output: 'ok', metrics: { turnCount: 2, tokenUsage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 } } },
    };
    const summary = {
      type: 'run-summary', runId: 'id', passed: true, hadExecutionErrors: false, hadGradingErrors: false,
      evals: [{
        name: 'must-pass-eval', evalFilePath: '/private/eval.yaml', variant: 'default', model: 'gpt-4o',
        passed: true, hadExecutionErrors: false, hadGradingErrors: false, scoringApplied: false,
        stimuliRun: 1, stimuliTotal: 1, durationMs: 95,
      }],
    };
    const parsed = parseNativeEvidence([trial, summary].map((row) => JSON.stringify(row)).join('\n'), 'id', 0);
    expect(parsed).toMatchObject({
      outcome: 'passed', executed: 1, passed: 1, failed: 0,
      turns: 2, durationMs: 95, tokens: { input: 100, output: 50, total: 150 },
    });
    expect(parsed.groups?.[0]?.overallScore).toBeUndefined();
    expect(parsed.groups?.[0]?.threshold).toBeUndefined();

    // Omitting scoringApplied altogether behaves the same as scoringApplied: false.
    const { scoringApplied: _omitted, ...evalWithoutScoringFlag } = summary.evals[0]!;
    const withoutFlag = parseNativeEvidence([
      trial, { ...summary, evals: [evalWithoutScoringFlag] },
    ].map((row) => JSON.stringify(row)).join('\n'), 'id', 0);
    expect(withoutFlag).toMatchObject({ outcome: 'passed', executed: 1, passed: 1, failed: 0 });
    expect(withoutFlag.groups?.[0]?.overallScore).toBeUndefined();

    // Top-level or per-group grading/execution errors fail closed as execution errors.
    expect(parseNativeEvidence([
      trial, { ...summary, hadGradingErrors: true },
    ].map((row) => JSON.stringify(row)).join('\n'), 'id', 1)).toMatchObject({
      outcome: 'error', category: 'execution', code: 'native-execution-error',
    });
    expect(parseNativeEvidence([
      trial, { ...summary, evals: [{ ...summary.evals[0], hadGradingErrors: true }] },
    ].map((row) => JSON.stringify(row)).join('\n'), 'id', 1)).toMatchObject({
      outcome: 'error', category: 'execution', code: 'native-execution-error',
    });
    expect(parseNativeEvidence([
      trial, { ...summary, evals: [{ ...summary.evals[0], hadExecutionErrors: true }] },
    ].map((row) => JSON.stringify(row)).join('\n'), 'id', 1)).toMatchObject({
      outcome: 'error', category: 'execution', code: 'native-execution-error',
    });

    // Operational error on an advisory detail still counts as an execution error.
    const advisoryErrorTrial = {
      ...trial,
      gradeResult: {
        ...trial.gradeResult,
        details: [
          trial.gradeResult.details[0],
          { name: 'advisory-check', kind: 'code', mustPass: false, status: 'error', passed: false, score: 0, evidence: 'crashed' },
        ],
      },
    };
    expect(parseNativeEvidence([advisoryErrorTrial, summary].map((row) => JSON.stringify(row)).join('\n'), 'id', 1))
      .toMatchObject({ outcome: 'error', category: 'execution', code: 'native-execution-error' });

    // Malformed boolean fields are rejected.
    const badMustPassTrial = {
      ...trial,
      gradeResult: { ...trial.gradeResult, details: [{ name: 'bad', passed: true, score: 1, mustPass: 'no' }] },
    };
    expect(() => parseNativeEvidence([badMustPassTrial, summary].map((row) => JSON.stringify(row)).join('\n'), 'id', 0))
      .toThrow(/malformed/);
    expect(() => parseNativeEvidence([trial, { ...summary, hadGradingErrors: 'yes' }].map((row) => JSON.stringify(row)).join('\n'), 'id', 0))
      .toThrow(/schema-mismatch/);
    expect(() => parseNativeEvidence([trial, { ...summary, evals: [{ ...summary.evals[0], scoringApplied: 'false' }] }].map((row) => JSON.stringify(row)).join('\n'), 'id', 0))
      .toThrow(/eval-summary/);
    expect(() => parseNativeEvidence([trial, { ...summary, evals: [{ ...summary.evals[0], hadGradingErrors: 'false' }] }].map((row) => JSON.stringify(row)).join('\n'), 'id', 0))
      .toThrow(/eval-summary/);
    expect(() => parseNativeEvidence([trial, { ...summary, evals: [{ ...summary.evals[0], hadExecutionErrors: 'false' }] }].map((row) => JSON.stringify(row)).join('\n'), 'id', 0))
      .toThrow(/eval-summary/);
  });
});

async function nativeFixture() {
  const root = await temporary();
  const project = join(root, 'project with spaces');
  const output = join(root, 'native output');
  await cp(resolve('tests', 'fixtures'), project, { recursive: true });
  await mkdir(output);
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
  return { root, project, output, engine, source };
}

describe('real Vally CLI, built-in mock executor, no models', () => {
  it('lints the entire project without selectors and catches invalid nested evals outside supplied selections', async () => {
    const fixture = await nativeFixture();
    const selected = inputs({ command: 'lint', 'eval-paths': '' });
    const env = nativeEnvironment(selected, fixture.source, fixture.root, '');
    const valid = await runNative(selected, fixture.engine, fixture.project, fixture.output, env);
    expect(valid.result).toMatchObject({ outcome: 'validated', executed: 0 });
    await mkdir(join(fixture.project, 'nested'));
    await writeFile(join(fixture.project, 'nested', 'invalid.eval.yaml'), 'name: [broken');
    const invalid = await runNative(inputs({ command: 'lint', 'eval-paths': 'pass.eval.yaml', suite: 'smoke', tags: 'cost=free' }), fixture.engine, fixture.project, fixture.output, env);
    expect(invalid.result).toMatchObject({ outcome: 'error', code: 'native-lint-failed' });
  }, NATIVE_TEST_TIMEOUT_MS);
  it('runs an actual suite under must-pass grading without deprecated scoring fields', async () => {
    const fixture = await nativeFixture();
    const selected = inputs({ 'eval-paths': '', suite: 'smoke', runs: '2', model: 'one,two' });
    const env = nativeEnvironment(selected, fixture.source, fixture.root, '');
    const actual = await runNative(selected, fixture.engine, fixture.project, fixture.output, env);
    expect(actual.result).toMatchObject({ outcome: 'passed', executed: 4, passed: 2, failed: 0 });
    expect(actual.result.groups).toHaveLength(2);
    expect(actual.result.groups?.map((group) => group.name)).toEqual(['deterministic-pass', 'deterministic-pass']);
    expect(actual.result.groups?.map((group) => group.model)).toEqual(['one', 'two']);
    for (const group of actual.result.groups ?? []) {
      expect(group.overallScore).toBeUndefined();
      expect(group.threshold).toBeUndefined();
      expect(group.turns).toEqual(expect.any(Number));
      expect(group.durationMs).toEqual(expect.any(Number));
      expect(group.durationMs!).toBeGreaterThanOrEqual(0);
      expect(group.tokens).toEqual({ input: 0, output: 0, total: 0 });
    }
    expect(actual.result.turns).toBe(
      (actual.result.groups ?? []).reduce((sum, group) => sum + (group.turns ?? 0), 0),
    );
    expect(actual.result.durationMs).toBe(
      (actual.result.groups ?? []).reduce((sum, group) => sum + (group.durationMs ?? 0), 0),
    );
    expect(actual.result.tokens).toEqual({ input: 0, output: 0, total: 0 });
    const reportPayload: Report = {
      schemaVersion: 2,
      reportId: 'evals',
      repository: 'github/evals-action',
      workflowRunId: 1,
      workflowRunAttempt: 1,
      sourceJob: 'evals',
      selection: 'a'.repeat(64),
      suite: 'smoke',
      command: 'run',
      revision: 'b'.repeat(40),
      outcome: actual.result.outcome,
      completeness: actual.result.completeness,
      category: actual.result.category,
      code: actual.result.code,
      ...(actual.result.executed !== undefined ? { executed: actual.result.executed } : {}),
      ...(actual.result.passed !== undefined ? { passed: actual.result.passed } : {}),
      ...(actual.result.failed !== undefined ? { failed: actual.result.failed } : {}),
      ...(actual.result.turns !== undefined ? { turns: actual.result.turns } : {}),
      ...(actual.result.durationMs !== undefined ? { durationMs: actual.result.durationMs } : {}),
      ...(actual.result.tokens !== undefined ? { tokens: actual.result.tokens } : {}),
      ...(actual.result.nativeRunId !== undefined ? { nativeRunId: actual.result.nativeRunId } : {}),
      ...(actual.result.groups !== undefined ? { groups: actual.result.groups } : {}),
    };
    expect(parseStructuredReport(structuredReport(reportPayload), {
      reportId: 'evals',
      repository: 'github/evals-action',
      workflowRunId: 1,
      workflowRunAttempt: 1,
      revision: 'b'.repeat(40),
    })).toEqual(reportPayload);
    expect(actual.files).toHaveLength(2);
  }, NATIVE_TEST_TIMEOUT_MS);
  it('preserves native include, exclude and comma-separated tag filters in real CLI execution', async () => {
    const fixture = await nativeFixture();
    const selected = inputs({ tags: 'cost=free,low\ncost!=paid' });
    const env = nativeEnvironment(selected, fixture.source, fixture.root, '');
    const actual = await runNative(selected, fixture.engine, fixture.project, fixture.output, env);
    expect(actual.result).toMatchObject({ outcome: 'passed', executed: 1, passed: 1, failed: 0 });
  }, NATIVE_TEST_TIMEOUT_MS);
  it('fails an actual native verdict and reports a fully skipped selection as not-run', async () => {
    const fixture = await nativeFixture();
    const env = nativeEnvironment(inputs(), fixture.source, fixture.root, '');
    const failed = await runNative(inputs({ 'eval-paths': 'fail.eval.yaml' }), fixture.engine, fixture.project, fixture.output, env);
    expect(failed.result).toMatchObject({ outcome: 'failed', executed: 1, failed: 1 });
    expect(failed.result.groups![0]!.failures).toEqual([
      { stimulus: 'greeting', grader: 'check-greeting', trials: [1] },
      { stimulus: 'greeting', grader: 'output-contains (1)', trials: [1] },
    ]);
    expect(JSON.stringify(failed.result)).not.toContain('intentionally-absent');
    const skipped = await runNative(inputs({ 'eval-paths': 'skipped.eval.yaml' }), fixture.engine, fixture.project, fixture.output, env);
    expect(skipped.result).toMatchObject({ outcome: 'not-run', executed: 0 });
  }, NATIVE_TEST_TIMEOUT_MS);
  it('does not turn missing suites or evidence-free discovery into success', async () => {
    const fixture = await nativeFixture();
    const env = nativeEnvironment(inputs(), fixture.source, fixture.root, '');
    for (const suite of ['missing', 'empty']) {
      const actual = await runNative(inputs({ 'eval-paths': '', suite }), fixture.engine, fixture.project, fixture.output, env);
      expect(actual.result).toMatchObject({ outcome: 'error', code: 'native-run-summary-missing' });
    }
  }, NATIVE_TEST_TIMEOUT_MS);
  it('refuses changed executable identity and mismatched native versions', async () => {
    const fixture = await nativeFixture();
    const env = nativeEnvironment(inputs(), fixture.source, fixture.root, '');
    await expect(runNative(inputs(), { ...fixture.engine, sha256: 'wrong' }, fixture.project, fixture.output, env)).rejects.toThrow(/executable-changed/);
    await expect(runNative(inputs(), { ...fixture.engine, version: '0.18.0' }, fixture.project, fixture.output, env)).rejects.toThrow(/version-mismatch/);
  }, NATIVE_TEST_TIMEOUT_MS);
  it('preserves actual ungraded runs and native grader operational errors', async () => {
    const fixture = await nativeFixture();
    const env = nativeEnvironment(inputs(), fixture.source, fixture.root, '');
    const ungraded = await runNative(inputs({ 'eval-paths': 'ungraded.eval.yaml' }), fixture.engine, fixture.project, fixture.output, env);
    expect(ungraded.result).toMatchObject({ outcome: 'passed', executed: 1, passed: 1 });
    const brokenGrader = await runNative(inputs({ 'eval-paths': 'grader-error.eval.yaml' }), fixture.engine, fixture.project, fixture.output, env);
    expect(brokenGrader.result).toMatchObject({ outcome: 'error', category: 'execution', code: 'native-execution-error' });
    expect(brokenGrader.result).not.toHaveProperty('failed');
  }, NATIVE_TEST_TIMEOUT_MS);
  it('passes advisory must_pass: false grader failures and fails closed on advisory grader errors in real Vally 0.22.0 CLI runs', async () => {
    const fixture = await nativeFixture();
    const env = nativeEnvironment(inputs(), fixture.source, fixture.root, '');
    await writeFile(join(fixture.project, 'advisory.eval.yaml'), [
      'name: advisory-pass',
      'type: capability',
      'defaults:',
      '  executor: mock',
      'stimuli:',
      '  - name: greeting',
      '    prompt: hello',
      '    graders:',
      '      - type: output-contains',
      '        config:',
      '          substring: hello',
      '      - type: output-contains',
      '        must_pass: false',
      '        config:',
      '          substring: intentionally-absent',
      '',
    ].join('\n'));
    const advisoryPass = await runNative(inputs({ 'eval-paths': 'advisory.eval.yaml' }), fixture.engine, fixture.project, fixture.output, env);
    expect(advisoryPass.result).toMatchObject({ outcome: 'passed', executed: 1, passed: 1, failed: 0 });
    expect(advisoryPass.result.groups?.[0]?.overallScore).toBeUndefined();
    expect(advisoryPass.result.groups?.[0]?.threshold).toBeUndefined();

    await writeFile(join(fixture.project, 'advisory-error.eval.yaml'), [
      'name: advisory-error',
      'type: capability',
      'defaults:',
      '  executor: mock',
      'stimuli:',
      '  - name: greeting',
      '    prompt: hello',
      '    graders:',
      '      - type: output-contains',
      '        config:',
      '          substring: hello',
      '      - type: synthetic-error',
      '        must_pass: false',
      '',
    ].join('\n'));
    const advisoryError = await runNative(inputs({ 'eval-paths': 'advisory-error.eval.yaml' }), fixture.engine, fixture.project, fixture.output, env);
    expect(advisoryError.result).toMatchObject({ outcome: 'error', category: 'execution', code: 'native-execution-error' });
    expect(advisoryError.result).not.toHaveProperty('failed');
  }, NATIVE_TEST_TIMEOUT_MS);
});

it('forwards cancellation to an owned model-free child and removes its process listeners', async () => {
  const root = await temporary();
  const entry = join(root, 'signal-child.cjs');
  const ready = join(root, 'ready');
  await writeFile(entry, "process.on('SIGINT', () => process.exit(130)); require('node:fs').writeFileSync(process.env.READY_FILE, 'ready'); setInterval(() => {}, 1000);");
  const engine: EngineIdentity = { entry, version: 'synthetic', integrity: '', sha256: '', dependencySha256: '', lockSha256: '' };
  const previous = process.listeners('SIGTERM');
  const child = invokeVally(engine, ['eval'], root, { ...inertEnvironment(process.env), READY_FILE: ready }, root);
  let result;
  try {
    await vi.waitFor(async () => expect(await readFile(ready, 'utf8')).toBe('ready'), { timeout: 5000 });
  } finally {
    const cancel = process.listeners('SIGTERM').find((listener) => !previous.includes(listener));
    expect(cancel).toBeDefined();
    cancel!('SIGTERM');
    result = await child;
  }
  expect(result.cancelled).toBe(true);
  expect(process.listeners('SIGTERM')).toEqual(previous);
}, 35_000);

it('reports child startup errors without swallowing them', async () => {
  const root = await temporary();
  const engine: EngineIdentity = { entry: 'unused', version: 'synthetic', integrity: '', sha256: '', dependencySha256: '', lockSha256: '' };
  await expect(invokeVally(engine, ['--version'], join(root, 'missing'), inertEnvironment(process.env), root)).rejects.toThrow(/process-start-failed/);
});
