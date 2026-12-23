import { describe, expect, it } from 'vitest';
import {
  classifyGroupTransition, displayCount, escapeMarkdown, formatDurationDelta, formatScoreDelta,
  formatSignedCount, formatTokenDelta, parseStructuredReport, renderComparisonSection,
  renderMatrix, renderReport, renderRunDiagnostics, renderSummary, structuredReport, type Report,
  type ReportExpectation,
} from '../src/reporting.js';
import { commentMarker, orderedBody, selectComment } from '../src/comments.js';
import type { WorkflowRunSource } from '../src/workflow-run.js';

describe('minimal presentation projections', () => {
  const report = (overrides: Partial<Report> = {}): Report => ({
    schemaVersion: 2, reportId: 'evals', repository: 'o/r', workflowRunId: 100, workflowRunAttempt: 1,
    sourceJob: 'evaluate', selection: 'b'.repeat(64), command: 'run', outcome: 'not-run',
    completeness: 'complete', revision: 'a'.repeat(40), category: 'none',
    code: 'native-empty-selection', executed: 0, ...overrides,
  });
  it('preserves count certainty and does not multiply heterogeneous rows', () => {
    expect(displayCount({ kind: 'exact', value: 4, unit: 'trials' })).toBe('4 trials');
    expect(displayCount({ kind: 'bounded', minimum: 0, maximum: 8, unit: 'retries', reason: 'conditional' })).toBe('0-8 retries (conditional)');
    expect(displayCount({ kind: 'unknown', unit: 'calls', reason: 'dynamic' })).toBe('unknown: calls (dynamic)');
    expect(displayCount({ kind: 'not-applicable', unit: 'comparisons', reason: 'not configured' })).toContain('not-applicable');
    const text = renderMatrix([{
      eval: 'one', case: 'case', variant: 'variant', model: 'model',
      repetitions: { kind: 'exact', value: 2, unit: 'trials' },
      workers: { kind: 'exact', value: 1, unit: 'workers' },
      timeout: { kind: 'unknown', unit: 'seconds', reason: 'native default' },
      conditionalRetries: { kind: 'bounded', minimum: 0, maximum: 4, unit: 'retries', reason: 'conditional' },
    }], 'partial');
    expect(text).toContain('(partial)');
    expect(text).toContain('2 trials');
    expect(text).toContain('Trials are not API calls or currency');
    expect(text).not.toContain('total');
  });
  it('escapes table injection, links, HTML and mentions', () => {
    expect(escapeMarkdown('<img>\n| [x](url) @team & `code`')).toBe('&lt;img&gt; \\| \\[x\\]\\(url\\) &#64;team &amp; \\`code\\`');
  });
  it('renders native eval names and suite selection without raw source paths', () => {
    const source = report({
      outcome: 'passed', suite: 'smoke @team', executed: 1, passed: 1, failed: 0,
      groups: [{
        identity: 'c'.repeat(64), name: 'my-eval | @team', passed: true,
        trials: 1, stimuliRun: 1, stimuliTotal: 1, skipped: 0,
      }],
    });
    const text = structuredReport(source);
    const parsed = parseStructuredReport(text, {
      reportId: 'evals', repository: 'o/r', workflowRunId: 100,
      workflowRunAttempt: 1, revision: 'a'.repeat(40),
    });
    expect(parsed.groups?.[0]?.name).toBe('my-eval | @team');
    const summary = renderSummary(parsed);
    expect(summary).toContain('Suite: smoke &#64;team');
    expect(summary).toContain('my-eval \\| &#64;team');
    expect(summary).not.toContain('c'.repeat(64));
    expect(text).not.toContain('evalFilePath');
  });
  it('bounds grader lists, rejects extra evidence and shows candidate failures outside collapsed telemetry', () => {
    const row = { stimulus: '<case>', grader: 'check', trials: [1, 3], omitted: 2, evidence: 'private' };
    const source = report({ outcome: 'failed', executed: 5, passed: 0, failed: 1, groups: [{
      identity: 'c'.repeat(64), passed: false, trials: 5, stimuliRun: 1, stimuliTotal: 1, skipped: 0,
      failures: [row], omittedFailures: 4,
    }] });
    const text = structuredReport(source);
    expect(text).not.toContain('private');
    const parsed = parseStructuredReport(text, source);
    const body = renderReport(parsed, { runUrl: 'run', baseline: { report: source } });
    for (const markdown of [renderSummary(parsed), body.split('<details>')[0]!]) {
      expect(markdown).toContain('&lt;case&gt;');
      expect(markdown).toContain('check: trials 1, 3 (2 more trials omitted)');
      expect(markdown).toContain('4 more grader rows omitted');
    }
    for (const bad of [{ evidence: 'private' }, { trials: [0] }, { trials: [3, 1] }, { grader: 'bad\nname' }]) {
      const raw = JSON.parse(text);
      Object.assign(raw.groups[0].failures[0], bad);
      expect(() => parseStructuredReport(JSON.stringify(raw), source)).toThrow();
    }
  });
  it('renders shared report evidence links and keeps execution diagnostics collapsed', () => {
    const candidate = report({
      reportId: 'evals-run', outcome: 'passed', suite: 'smoke @team',
      executed: 1, passed: 1, failed: 0,
      engine: { version: '0.21.0', sha256: 'a'.repeat(64), dependencySha256: 'b'.repeat(64), lockSha256: 'c'.repeat(64) },
      groups: [{
        identity: 'c'.repeat(64), name: 'eval | @team', passed: true,
        trials: 1, stimuliRun: 1, stimuliTotal: 1, skipped: 0,
      }],
    });
    const lint = report({ reportId: 'evals-lint', command: 'lint', outcome: 'validated', executed: 0 });
    const baseline = report({
      reportId: 'evals-baseline', outcome: 'failed', executed: 1, passed: 0, failed: 1,
      groups: [{
        identity: 'c'.repeat(64), name: 'eval | @team', passed: false,
        trials: 1, stimuliRun: 1, stimuliTotal: 0, skipped: 0,
      }],
    });
    const runUrl = 'https://github.com/o/r/actions/runs/100';
    const body = renderReport(candidate, {
      runUrl, artifactId: 123,
      companion: { report: lint, artifactId: 124 },
      baseline: { report: baseline, artifactId: 125 },
    });
    const diagnostics = renderRunDiagnostics(candidate);

    expect(body).toContain('Suite:** smoke &#64;team');
    expect(body).toContain('| Eval | Trials | Result |');
    expect(body).toContain('eval \\| &#64;team');
    expect(body).toContain(`${runUrl}/artifacts/123`);
    expect(body).toContain(`${runUrl}/artifacts/124`);
    expect(body).toContain(`${runUrl}/artifacts/125`);
    expect(diagnostics).toContain('<summary>Run diagnostics</summary>');
    expect(diagnostics).toContain('| Category | none |');
    expect(diagnostics).toContain('| Diagnostic | native-empty-selection |');
    expect(diagnostics).toContain('| Vally version | 0.21.0 |');
    expect(diagnostics).toContain(`| Executable SHA-256 | ${'a'.repeat(64)} |`);
  });
  it('does not turn unknown counts or not-run into a pass', () => {
    const notRun = report();
    expect(renderSummary(notRun)).toContain('Not an evaluation pass');
    expect(renderSummary(notRun)).toContain('Executed: 0');
    const unknown: Report = { ...notRun };
    delete unknown.executed;
    expect(renderSummary(unknown)).toContain('Executed: unknown');
    const serialized = structuredReport({ ...notRun, secret: 'must not appear', transcript: 'private' } as Report);
    expect(serialized).not.toMatch(/secret|private|transcript/);
    expect(JSON.parse(serialized)).not.toHaveProperty('passed');
    expect(JSON.parse(structuredReport({
      ...notRun, passed: 0, failed: 0,
      engine: { version: '0.19.0', sha256: 'engine' },
    }))).toMatchObject({ passed: 0, failed: 0, engine: { version: '0.19.0' } });
  });
  it('validates a downloaded report against the exact workflow identity', () => {
    const source = report({
      outcome: 'passed', executed: 1, passed: 1, failed: 0,
      groups: [{ identity: 'c'.repeat(64), passed: true, trials: 1, stimuliRun: 1, stimuliTotal: 1, skipped: 0 }],
      engine: { version: '0.19.0', sha256: 'd'.repeat(64), dependencySha256: 'e'.repeat(64), lockSha256: 'f'.repeat(64) },
    });
    const text = structuredReport(source);
    expect(parseStructuredReport(text, {
      reportId: 'evals', repository: 'o/r', workflowRunId: 100,
      workflowRunAttempt: 1, revision: 'a'.repeat(40),
    })).toEqual(source);
    for (const expected of [
      { reportId: 'other' }, { repository: 'other/r' }, { workflowRunId: 101 },
      { workflowRunAttempt: 2 }, { revision: '9'.repeat(40) },
    ]) {
      expect(() => parseStructuredReport(text, {
        reportId: 'evals', repository: 'o/r', workflowRunId: 100,
        workflowRunAttempt: 1, revision: 'a'.repeat(40), ...expected,
      })).toThrow(/identity/);
    }
  });
  describe('workflow_run source identity', () => {
    const source: WorkflowRunSource = {
      workflow: '.github/workflows/ci.yml', runId: 456, attempt: 2, head: 'd'.repeat(40),
      pullNumber: 3, baseRef: 'main', base: 'e'.repeat(40), trustedWorkflowSha: 'b'.repeat(40),
    };
    const push: WorkflowRunSource = {
      workflow: source.workflow, runId: 456, attempt: 2, head: source.head, trustedWorkflowSha: source.trustedWorkflowSha,
    };
    const passed = (value: WorkflowRunSource = source) => report({
      outcome: 'passed', executed: 1, passed: 1, failed: 0, source: value,
      groups: [{ identity: 'c'.repeat(64), passed: true, trials: 1, stimuliRun: 1, stimuliTotal: 1, skipped: 0 }],
    });
    const expectation = (change: Partial<ReportExpectation> = {}): ReportExpectation => ({
      reportId: 'evals', repository: 'o/r', workflowRunId: 100,
      workflowRunAttempt: 1, revision: 'a'.repeat(40), source, ...change,
    });
    const artifact = (change: Record<string, unknown> = {}) => JSON.stringify({ ...passed(), ...change });
    const withSource = (change: Record<string, unknown>, rest: Record<string, unknown> = {}) =>
      artifact({ source: { ...source, ...change }, ...rest });
    const earlyError = { outcome: 'error', category: 'execution', code: 'workflow-run-source-mismatch',
      executed: undefined, passed: undefined, failed: undefined, groups: undefined };

    it('round-trips PR and push sources and accepts a recorded base the expectation omits', () => {
      for (const value of [source, push]) {
        expect(parseStructuredReport(structuredReport(passed(value)), expectation({ source: value }))).toEqual(passed(value));
      }
      const withoutBase: WorkflowRunSource = { ...source };
      delete withoutBase.base;
      expect(parseStructuredReport(artifact(), expectation({ source: withoutBase })).source).toEqual(source);
    });
    it.each([
      ['an unknown key', withSource({ token: 'x' })],
      ['only a PR number', artifact({ source: { ...push, pullNumber: 3 } })],
      ['a PR without a base', artifact({ source: { ...push, pullNumber: 3, baseRef: 'main' } })],
      ['a base without a PR', artifact({ source: { ...push, base: source.base } })],
      ['an uppercase head', withSource({ head: 'D'.repeat(40) })],
      ['a short base', withSource({ base: 'e'.repeat(39) })],
      ['a non-hex trusted workflow SHA', withSource({ trustedWorkflowSha: 'g'.repeat(40) })],
      ['a nested workflow path', withSource({ workflow: '.github/workflows/nested/ci.yml' })],
      ['a bare workflow path', withSource({ workflow: 'ci.yml' })],
      ['a non-YAML workflow path', withSource({ workflow: '.github/workflows/ci.txt' })],
      ['a backslash workflow path', withSource({ workflow: '.github\\workflows\\ci.yml' })],
      ['a traversing workflow path', withSource({ workflow: '.github/workflows/../ci.yml' })],
      ['a zero attempt', withSource({ attempt: 0 })],
    ])('rejects a source with %s', (_name, text) => {
      expect(() => parseStructuredReport(text, expectation())).toThrow(/Invalid structured report source/);
    });
    it.each([
      ['run', withSource({ runId: 457 })],
      ['attempt', withSource({ attempt: 1 })],
      ['workflow', withSource({ workflow: '.github/workflows/other.yml' })],
      ['head', withSource({ head: 'f'.repeat(40) })],
      ['trusted workflow', withSource({ trustedWorkflowSha: 'c'.repeat(40) })],
      ['PR number', withSource({ pullNumber: 4 })],
      ['base ref', withSource({ baseRef: 'release' })],
      ['base', withSource({ base: 'f'.repeat(40) })],
      ['push-for-PR', artifact({ source: push })],
      ['missing-source', artifact({ source: undefined })],
      ['missing-source known-revision error', artifact({ source: undefined, ...earlyError })],
      ['missing-source unknown-revision not-run', artifact({ source: undefined, revision: 'unknown', outcome: 'not-run', executed: 0 })],
      ['early-error source', withSource({ attempt: 1 }, { revision: 'unknown', ...earlyError })],
    ])('rejects a %s mismatch', (_name, text) => {
      expect(() => parseStructuredReport(text, expectation())).toThrow(/identity/);
    });
    it('rejects PR sources for push expectations and sources nobody expected', () => {
      const sourceFree = expectation();
      delete sourceFree.source;
      expect(() => parseStructuredReport(artifact(), expectation({ source: push }))).toThrow(/identity/);
      expect(() => parseStructuredReport(artifact(), sourceFree)).toThrow(/identity/);
    });
    it('accepts unknown revisions only for errors and never for successful reports', () => {
      const unsourced = artifact({ source: undefined, revision: 'unknown', ...earlyError });
      expect(parseStructuredReport(unsourced, expectation())).toMatchObject({ revision: 'unknown', outcome: 'error' });
      expect(parseStructuredReport(unsourced, expectation()).source).toBeUndefined();
      expect(parseStructuredReport(artifact({ revision: 'unknown', ...earlyError }), expectation()).source).toEqual(source);
      expect(parseStructuredReport(artifact(), expectation({ revision: 'unknown' })).revision).toBe('a'.repeat(40));
      expect(() => parseStructuredReport(artifact({ revision: 'unknown' }), expectation()))
        .toThrow(/requires a checkout revision/);
      expect(() => parseStructuredReport(artifact({ revision: 'unknown' }), expectation({ revision: 'unknown' })))
        .toThrow(/requires a checkout revision/);
    });
    it('requires a checkout revision for an empty not-run report', () => {
      const empty = { outcome: 'not-run', executed: 0, passed: 0, failed: 0, groups: [],
        code: 'native-empty-selection' };
      expect(parseStructuredReport(artifact(empty), expectation())).toMatchObject(empty);
      for (const revision of ['a'.repeat(40), 'unknown']) {
        expect(() => parseStructuredReport(artifact({ ...empty, revision: 'unknown' }), expectation({ revision })))
          .toThrow(/requires a checkout revision/);
      }
    });
    it.each([
      ['executed results', { executed: 1, passed: 1, failed: 0, groups: passed().groups }],
      ['engine identity', { engine: { version: '0.19.0', sha256: 'd'.repeat(64) } }],
      ['native run identity', { nativeRunId: 'synthetic-run' }],
      ['zero-trial groups', { executed: 0, groups: [{
        identity: 'c'.repeat(64), passed: false, trials: 0, stimuliRun: 0, stimuliTotal: 1, skipped: 1,
      }] }],
    ])('requires a checkout revision for %s even in an error report', (_name, evidence) => {
      const error = { ...earlyError, ...evidence };
      expect(parseStructuredReport(artifact(error), expectation())).toMatchObject(evidence);
      expect(() => parseStructuredReport(artifact({ ...error, revision: 'unknown' }), expectation()))
        .toThrow(/Native evidence requires a checkout revision/);
    });
    it('claims a verified base only for a known merge revision', () => {
      const withoutBase: WorkflowRunSource = { ...source };
      delete withoutBase.base;
      const unverified = { ...source, base: 'f'.repeat(40) };
      const early = parseStructuredReport(artifact({ source: unverified, revision: 'unknown', ...earlyError }),
        expectation({ source: withoutBase, revision: 'unknown' }));
      const diagnostics = renderRunDiagnostics(early);
      expect(diagnostics).toContain(`| Source head | ${source.head} |`);
      expect(diagnostics).toContain('| Source PR | #3 |');
      expect(diagnostics).not.toContain('Verified base');
      expect(diagnostics).not.toContain(unverified.base);
      expect(renderRunDiagnostics(passed())).toContain(`| Verified base | main at ${source.base} |`);
    });
  });
  it('rejects arbitrary, malformed, inconsistent, oversized or recursively reportable data', () => {
    const expectation = {
      reportId: 'evals', repository: 'o/r', workflowRunId: 100,
      workflowRunAttempt: 1, revision: 'a'.repeat(40),
    };
    const mutate = (change: Record<string, unknown>) => JSON.stringify({ ...report(), ...change });
    for (const text of [
      'not-json', mutate({ schemaVersion: 1 }), mutate({ extra: 'raw runner data' }),
      mutate({ command: 'report' }), mutate({ outcome: 'passed', executed: 0, failed: 0 }),
      mutate({ suite: 'bad\nsuite' }),
      mutate({ suite: 'lint-only', command: 'lint' }),
      mutate({ outcome: 'failed', executed: 1, failed: 0 }),
      mutate({ outcome: 'not-run', executed: 1 }),
      mutate({ outcome: 'validated', command: 'run', executed: 0 }),
      mutate({
        outcome: 'passed', executed: 1, passed: 1, failed: 0,
        groups: [{ identity: 'c'.repeat(64), passed: false, trials: 1, stimuliRun: 1, stimuliTotal: 1, skipped: 0 }],
      }),
      mutate({
        outcome: 'failed', executed: 1, passed: 1, failed: 0,
        groups: [{ identity: 'c'.repeat(64), passed: true, trials: 1, stimuliRun: 1, stimuliTotal: 1, skipped: 0 }],
      }),
      mutate({
        outcome: 'passed', executed: 1, passed: 1, failed: 0,
        groups: [{ identity: 'c'.repeat(64), passed: true, trials: 1, stimuliRun: 2, stimuliTotal: 2, skipped: 0 }],
      }),
      mutate({
        outcome: 'passed', executed: 1, passed: 1, failed: 0,
        groups: [{ identity: 'c'.repeat(64), name: 'bad\nname', passed: true, trials: 1, stimuliRun: 1, stimuliTotal: 1, skipped: 0 }],
      }),
      mutate({
        outcome: 'not-run', executed: 0, passed: 0, failed: 0,
        groups: [{ identity: 'c'.repeat(64), passed: true, trials: 0, stimuliRun: 1, stimuliTotal: 1, skipped: 0 }],
      }),
      mutate({
        outcome: 'failed', executed: 1, passed: 0, failed: 1,
        groups: [{ identity: 'c'.repeat(64), passed: false, trials: 1, stimuliRun: 0, stimuliTotal: 1, skipped: 1 }],
      }),
      mutate({ outcome: 'not-run', executed: 0, groups: undefined }),
      mutate({ groups: Array.from({ length: 1001 }, () => ({})) }),
    ]) expect(() => parseStructuredReport(text, expectation)).toThrow();
  });
  it('round-trips and validates optional group scores, duration, and tokens while enforcing byte budgets', () => {
    const expectation = {
      reportId: 'evals', repository: 'o/r', workflowRunId: 100,
      workflowRunAttempt: 1, revision: 'a'.repeat(40),
    };
    const rich = report({
      outcome: 'passed', executed: 2, passed: 1, failed: 0,
      turns: 6,
      durationMs: 120,
      tokens: { input: 300, output: 150, total: 450 },
      groups: [{
        identity: 'c'.repeat(64), name: 'rich-eval', model: 'gpt-4o', passed: true,
        trials: 2, stimuliRun: 2, stimuliTotal: 2, skipped: 0,
        overallScore: 0.95, threshold: 0.8, turns: 6, durationMs: 120,
        tokens: { input: 300, output: 150, total: 450 },
      }],
    });
    const serialized = structuredReport(rich);
    const parsed = parseStructuredReport(serialized, expectation);
    expect(parsed).toEqual(rich);
    const summary = renderSummary(parsed);
    expect(summary).toContain('Turns: 6. Duration: 120ms. Tokens: 450 (300 in / 150 out).');
    expect(summary).toContain('| Eval | Trials executed | Stimuli run | Skipped | Native verdict |');
    expect(summary).toContain('## Quality and token usage');
    expect(summary).toContain('| Eval | Model | Verdict | Score | Turns | Duration | Tokens |');
    expect(summary).toContain('| rich-eval | gpt-4o | passed | 0.95 (threshold 0.80) | 6 | 120ms | 450 tokens (300 in / 150 out) |');

    // Enforces 25-group cap and UTF-8 byte budget on the quality table.
    const manyGroups = Array.from({ length: 30 }, (_, index) => ({
      identity: index.toString(16).padStart(64, '0'),
      name: `eval-${index}-${'&'.repeat(200)}`,
      passed: true,
      trials: 1,
      stimuliRun: 1,
      stimuliTotal: 1,
      skipped: 0,
      overallScore: 0.9,
      threshold: 0.8,
      durationMs: 10,
      tokens: { input: 5, output: 5, total: 10 },
    }));
    const largeReport = report({
      outcome: 'passed',
      executed: 30,
      passed: 30,
      failed: 0,
      durationMs: 300,
      tokens: { input: 150, output: 150, total: 300 },
      groups: manyGroups,
    });
    const largeSummary = renderSummary(largeReport);
    expect(largeSummary).toContain('Further groups are available in the structured artifact.');
    expect(Buffer.byteLength(largeSummary, 'utf8')).toBeLessThan(100_000);

    // Enforces 1,000,000-byte artifact budget for 1,000 CJK-named groups with metrics.
    const cjkGroups = Array.from({ length: 1000 }, (_, index) => ({
      identity: index.toString(16).padStart(64, '0'),
      name: `${'測'.repeat(220)}${index}`,
      model: 'gpt-4o',
      passed: true,
      trials: 1,
      stimuliRun: 1,
      stimuliTotal: 1,
      skipped: 0,
      overallScore: 0.95,
      threshold: 0.8,
      turns: 3,
      durationMs: 10,
      tokens: { input: 5, output: 5, total: 10 },
    }));
    const cjkReport = report({
      outcome: 'passed',
      executed: 1000,
      passed: 1000,
      failed: 0,
      turns: 3_000,
      durationMs: 10_000,
      tokens: { input: 5_000, output: 5_000, total: 10_000 },
      groups: cjkGroups,
    });
    const cjkSerialized = structuredReport(cjkReport);
    expect(Buffer.byteLength(cjkSerialized, 'utf8')).toBeLessThanOrEqual(1_000_000);
    const cjkParsed = parseStructuredReport(cjkSerialized, expectation);
    expect(cjkParsed.turns).toBe(3_000);
    expect(cjkParsed.durationMs).toBe(10_000);
    expect(cjkParsed.tokens).toEqual({ input: 5_000, output: 5_000, total: 10_000 });
    expect(cjkParsed.groups).toHaveLength(1000);
    expect(cjkParsed.groups?.[0]?.overallScore).toBeUndefined();
    expect(cjkParsed.groups?.[0]?.turns).toBeUndefined();

    const escapedControlGroups = Array.from({ length: 1000 }, (_, i) => ({
      identity: i.toString(16).padStart(64, '0'),
      name: `${'\u0001'.repeat(134)}${i}`,
      model: 'gpt-4o',
      passed: true,
      trials: 1,
      stimuliRun: 1,
      stimuliTotal: 1,
      skipped: 0,
      overallScore: 0.9,
      threshold: 0.8,
      turns: 3,
      durationMs: 10,
      tokens: { input: 5, output: 5, total: 10 },
    }));
    const escapedControlReport = report({
      outcome: 'passed',
      executed: 1000,
      passed: 1000,
      failed: 0,
      turns: 3_000,
      durationMs: 10_000,
      tokens: { input: 5_000, output: 5_000, total: 10_000 },
      groups: escapedControlGroups,
    });
    const escapedControlSerialized = structuredReport(escapedControlReport);
    expect(Buffer.byteLength(escapedControlSerialized, 'utf8')).toBeLessThanOrEqual(1_000_000);
    const escapedControlParsed = parseStructuredReport(escapedControlSerialized, expectation);
    expect(escapedControlParsed.groups).toHaveLength(1000);
    expect(escapedControlParsed.groups?.[0]?.name).toBeUndefined();
    expect(escapedControlParsed.groups?.[0]?.model).toBeUndefined();
    expect(escapedControlParsed.turns).toBe(3_000);
    expect(escapedControlParsed.durationMs).toBe(10_000);
    expect(escapedControlParsed.tokens).toEqual({ input: 5_000, output: 5_000, total: 10_000 });

    const partialGroupMetrics = report({
      outcome: 'passed',
      executed: 4,
      passed: 2,
      failed: 0,
      groups: [
        rich.groups![0]!,
        {
          identity: 'd'.repeat(64), name: 'partial-metrics', passed: true,
          trials: 2, stimuliRun: 2, stimuliTotal: 2, skipped: 0,
        },
      ],
    });
    expect(parseStructuredReport(structuredReport(partialGroupMetrics), expectation)).toEqual(partialGroupMetrics);

    const badGroup = (overrides: Record<string, unknown>) => JSON.stringify({
      ...rich,
      groups: [{ ...rich.groups![0], ...overrides }],
    });
    for (const invalid of [
      JSON.stringify({ ...rich, turns: -1 }),
      JSON.stringify({ ...rich, turns: 999 }),
      JSON.stringify({ ...rich, durationMs: -1 }),
      JSON.stringify({ ...rich, durationMs: 999 }),
      JSON.stringify({ ...rich, tokens: { total: -1 } }),
      JSON.stringify({ ...rich, tokens: { input: 300, total: 450 } }),
      JSON.stringify({ ...rich, tokens: { input: 300, output: 200, total: 450 } }),
      JSON.stringify({ ...rich, tokens: { input: 300, output: 150, total: 999 } }),
      JSON.stringify({ ...rich, tokens: { total: 10, extra: 1 } }),
      JSON.stringify({ ...report(), turns: 2, groups: [] }),
      JSON.stringify({ ...report(), durationMs: 10, groups: [] }),
      JSON.stringify({ ...report(), tokens: { total: 10 }, groups: [] }),
      JSON.stringify({
        ...rich,
        executed: 4,
        passed: 2,
        durationMs: 240,
        tokens: { input: 600, output: 300, total: 900 },
        groups: [
          rich.groups![0],
          {
            identity: 'd'.repeat(64), name: 'partial-metrics', passed: true,
            trials: 2, stimuliRun: 2, stimuliTotal: 2, skipped: 0,
          },
        ],
      }),
      badGroup({ model: 'bad\nmodel' }),
      badGroup({ model: 'm'.repeat(129) }),
      badGroup({ overallScore: 1.2 }),
      badGroup({ overallScore: -0.1 }),
      badGroup({ threshold: 2 }),
      badGroup({ overallScore: 0.9, threshold: undefined }),
      badGroup({ turns: -1 }),
      badGroup({ durationMs: -5 }),
      badGroup({ tokens: { input: -1, output: 5, total: 4 } }),
      badGroup({ tokens: { input: 10, total: 10 } }),
      badGroup({ tokens: { input: 6, output: 6, total: 10 } }),
      badGroup({ cases: [{ stimulus: 'not-allowed', passed: true }] }),
      JSON.stringify({
        ...report({ outcome: 'not-run', executed: 0, passed: 0, failed: 0 }),
        groups: [{
          identity: 'c'.repeat(64), name: 'skipped-eval', passed: true,
          trials: 0, stimuliRun: 0, stimuliTotal: 1, skipped: 1,
          turns: 1,
        }],
      }),
      JSON.stringify({
        ...report({ outcome: 'not-run', executed: 0, passed: 0, failed: 0 }),
        groups: [{
          identity: 'c'.repeat(64), name: 'skipped-eval', passed: true,
          trials: 0, stimuliRun: 0, stimuliTotal: 1, skipped: 1,
          durationMs: 10,
        }],
      }),
      JSON.stringify({
        ...report({ outcome: 'not-run', executed: 0, passed: 0, failed: 0 }),
        groups: [{
          identity: 'c'.repeat(64), name: 'skipped-eval', passed: true,
          trials: 0, stimuliRun: 0, stimuliTotal: 1, skipped: 1,
          tokens: { total: 10 },
        }],
      }),
    ]) {
      expect(() => parseStructuredReport(invalid, expectation)).toThrow();
    }
  });
  it('renders Baseline vs. Candidate comparison summaries, group transitions, and byte budgets', () => {
    const baseline = report({
      reportId: 'evals-baseline',
      outcome: 'failed', executed: 2, passed: 0, failed: 1,
      turns: 8,
      durationMs: 38_523,
      tokens: { input: 71_752, output: 1_447, total: 73_199 },
      groups: [{
        identity: 'c'.repeat(64), name: 'pr-description', passed: false,
        trials: 2, stimuliRun: 2, stimuliTotal: 2, skipped: 0,
        overallScore: 0.9375, threshold: 1, turns: 8, durationMs: 38_523,
        tokens: { input: 71_752, output: 1_447, total: 73_199 },
      }],
    });
    const candidate = report({
      outcome: 'passed', executed: 2, passed: 1, failed: 0,
      turns: 6,
      durationMs: 34_122,
      tokens: { input: 72_017, output: 991, total: 73_008 },
      groups: [{
        identity: 'c'.repeat(64), name: 'pr-description', passed: true,
        trials: 2, stimuliRun: 2, stimuliTotal: 2, skipped: 0,
        overallScore: 1, threshold: 1, turns: 6, durationMs: 34_122,
        tokens: { input: 72_017, output: 991, total: 73_008 },
      }],
    });
    const summary = renderSummary(candidate, baseline);
    expect(summary).toContain('## Baseline vs. Candidate comparison');
    expect(summary).toContain('| Outcome | failed | passed | fixed |');
    expect(summary).toContain('| Passed | 0 | 1 | +1 |');
    expect(summary).toContain('| Failed | 1 | 0 | -1 |');
    expect(summary).toContain('| Turns | 8 | 6 | -2 |');
    expect(summary).toContain('| Duration | 38523ms | 34122ms | -4401ms (-11.4%) |');
    expect(summary).toContain('| Tokens | 73199 tokens (71752 in / 1447 out) | 73008 tokens (72017 in / 991 out) | -191 tokens (-0.3%; out: -456 / -31.5%) |');
    expect(summary).toContain('| pr-description | failed (0.94) | passed (1.00) | +0.06 | -2 | -4401ms (-11.4%) | -191 tokens (-0.3%; out: -456 / -31.5%) | fixed |');

    expect(formatSignedCount(undefined, 1)).toBe('-');
    expect(formatSignedCount(2, 2)).toBe('0');
    expect(formatScoreDelta(undefined, 1)).toBe('-');
    expect(formatScoreDelta(0.9, 0.9)).toBe('0.00');
    expect(formatScoreDelta(0.9, 0.9004)).toBe('0.00');
    expect(formatScoreDelta(0.9, 0.901)).toBe('+0.001');
    expect(formatScoreDelta(0.9, 0.899)).toBe('-0.001');
    expect(formatScoreDelta(0.9, 0.7)).toBe('-0.20');
    expect(formatDurationDelta(undefined, 10)).toBe('-');
    expect(formatDurationDelta(100, 100)).toBe('0ms (0.0%)');
    expect(formatDurationDelta(100, 150)).toBe('+50ms (+50.0%)');
    expect(formatTokenDelta(undefined, { total: 10 })).toBe('-');
    expect(formatTokenDelta({ total: 100 }, { total: 100 })).toBe('0 tokens (0.0%)');
    expect(formatTokenDelta({ total: 0 }, { total: 0 })).toBe('0 tokens (0.0%)');
    expect(formatTokenDelta({ input: 50, output: 50, total: 100 }, { input: 60, output: 60, total: 120 }))
      .toBe('+20 tokens (+20.0%; out: +10 / +20.0%)');

    const baseGroup = baseline.groups![0]!;
    const candGroup = candidate.groups![0]!;
    expect(classifyGroupTransition(undefined, candGroup)).toBe('added');
    expect(classifyGroupTransition(baseGroup, undefined)).toBe('removed');
    expect(classifyGroupTransition({ ...baseGroup, trials: 0, stimuliRun: 0 }, candGroup)).toBe('not-run');
    expect(classifyGroupTransition(candGroup, baseGroup)).toBe('regressed');
    expect(classifyGroupTransition({ ...candGroup, overallScore: 0.8 }, { ...candGroup, overallScore: 0.95 })).toBe('improved-score');
    expect(classifyGroupTransition({ ...candGroup, overallScore: 0.95 }, { ...candGroup, overallScore: 0.8 })).toBe('regressed');
    expect(classifyGroupTransition({ ...candGroup, overallScore: 0.9 }, { ...candGroup, overallScore: 0.9002 })).toBe('unchanged');
    expect(classifyGroupTransition({ ...candGroup, tokens: { total: 200 } }, { ...candGroup, tokens: { total: 100 } })).toBe('reduced-tokens');
    expect(classifyGroupTransition({ ...candGroup, tokens: { total: 100 } }, { ...candGroup, tokens: { total: 200 } })).toBe('increased-tokens');
    expect(classifyGroupTransition({ ...candGroup, tokens: { input: 100, output: 100, total: 200 } }, { ...candGroup, tokens: { input: 250, output: 80, total: 330 } })).toBe('increased-tokens');
    expect(classifyGroupTransition({ ...candGroup, tokens: { input: 100, output: 100, total: 200 } }, { ...candGroup, tokens: { input: 120, output: 80, total: 200 } })).toBe('reduced-tokens');
    expect(classifyGroupTransition({ ...candGroup, tokens: { input: 100, output: 80, total: 200 } }, { ...candGroup, tokens: { input: 80, output: 100, total: 200 } })).toBe('increased-tokens');
    expect(classifyGroupTransition({ ...candGroup, tokens: { total: 100 } }, { ...candGroup, tokens: { total: 100 } })).toBe('unchanged');

    expect(renderComparisonSection('### Compare', baseline, candidate, 25, 0)).toBe('');
    expect(renderComparisonSection('### Compare', baseline, candidate, 25, 50)).toBe('');
    const noGroups = renderComparisonSection('### Compare', { ...baseline, groups: [] }, { ...candidate, groups: [] });
    expect(noGroups).toContain('| Outcome | failed | passed | fixed |');
    expect(noGroups).not.toContain('| Eval | Baseline |');
    const missingBaselineGroups = renderComparisonSection('### Compare', report({ outcome: 'error' }), candidate);
    expect(missingBaselineGroups).toContain('| Outcome | error | passed | error -> passed |');
    expect(missingBaselineGroups).not.toContain('| Eval | Baseline |');
    const regressedSummary = renderComparisonSection('### Compare', candidate, baseline);
    expect(regressedSummary).toContain('| Outcome | passed | failed | regressed |');
    const unchangedSummary = renderComparisonSection('### Compare', candidate, { ...candidate, executed: 4 });
    expect(unchangedSummary).toContain('| Outcome | passed | passed | unchanged |');
    expect(unchangedSummary).toContain('| Duration | 34122ms | 34122ms | - |');
    const otherTransition = renderComparisonSection('### Compare', report({ outcome: 'error' }), report({ outcome: 'cancelled' }));
    expect(otherTransition).toContain('| Outcome | error | cancelled | error -> cancelled |');
    const tightBudget = renderComparisonSection('### Compare', baseline, candidate, 25, 410);
    expect(tightBudget).toContain('| Outcome | failed | passed | fixed |');
    expect(tightBudget).not.toContain('| pr-description |');
    const rowOverflowBudget = renderComparisonSection('### Compare', baseline, candidate, 25, 510);
    expect(rowOverflowBudget).toContain('| Outcome | failed | passed | fixed |');
    expect(rowOverflowBudget).not.toContain('| pr-description |');
  });
  it('omits Score and Score Delta columns when Vally 0.22 must-pass reports omit overallScore/threshold', () => {
    const expectation = {
      reportId: 'evals', repository: 'o/r', workflowRunId: 100,
      workflowRunAttempt: 1, revision: 'a'.repeat(40),
    };
    const baseline = report({
      reportId: 'evals-baseline',
      outcome: 'failed', executed: 2, passed: 0, failed: 1,
      turns: 8, durationMs: 38_523,
      tokens: { input: 71_752, output: 1_447, total: 73_199 },
      groups: [{
        identity: 'c'.repeat(64), name: 'must-pass-eval', model: 'gpt-4o', passed: false,
        trials: 2, stimuliRun: 2, stimuliTotal: 2, skipped: 0,
        turns: 8, durationMs: 38_523,
        tokens: { input: 71_752, output: 1_447, total: 73_199 },
      }],
    });
    const candidate = report({
      outcome: 'passed', executed: 2, passed: 1, failed: 0,
      turns: 6, durationMs: 34_122,
      tokens: { input: 72_017, output: 991, total: 73_008 },
      groups: [{
        identity: 'c'.repeat(64), name: 'must-pass-eval', model: 'gpt-4o', passed: true,
        trials: 2, stimuliRun: 2, stimuliTotal: 2, skipped: 0,
        turns: 6, durationMs: 34_122,
        tokens: { input: 72_017, output: 991, total: 73_008 },
      }],
    });
    expect(parseStructuredReport(structuredReport(candidate), expectation)).toEqual(candidate);
    const summary = renderSummary(candidate, baseline);
    expect(summary).toContain('| Eval | Model | Verdict | Turns | Duration | Tokens |');
    expect(summary).toContain('| must-pass-eval | gpt-4o | passed | 6 | 34122ms | 73008 tokens (72017 in / 991 out) |');
    expect(summary).not.toContain('| Score |');
    expect(summary).toContain('| Eval | Baseline | Candidate | Turns Delta | Duration Delta | Token Delta | Transition |');
    expect(summary).toContain('| must-pass-eval | failed | passed | -2 | -4401ms (-11.4%) | -191 tokens (-0.3%; out: -456 / -31.5%) | fixed |');
    expect(summary).not.toContain('| Score Delta |');

    const prBody = renderReport(candidate, {
      runUrl: 'https://github.com/o/r/actions/runs/100',
      artifactId: 123,
      baseline: { report: baseline, artifactId: 125 },
    });
    expect(prBody).toContain('# Evals: ✅ Ship (passed)');
    expect(prBody).toContain('| **must-pass-eval** | ✅ **Ship** | Fixed failing eval · -31.5% output tokens (-456) · -11.4% duration |');
    expect(prBody).not.toContain('score ');

    // Mixed scored baseline (<=0.21) vs scoreless candidate (0.22) keeps Score Delta column and renders '-' safely.
    const scoredBaseline = report({
      ...baseline,
      groups: [{ ...baseline.groups![0]!, overallScore: 0.75, threshold: 0.8 }],
    });
    const mixedComparison = renderComparisonSection('### Compare', scoredBaseline, candidate);
    expect(mixedComparison).toContain('| Eval | Baseline | Candidate | Score Delta | Turns Delta | Duration Delta | Token Delta | Transition |');
    expect(mixedComparison).toContain('| must-pass-eval | failed (0.75) | passed | - | -2 | -4401ms (-11.4%) | -191 tokens (-0.3%; out: -456 / -31.5%) | fixed |');
  });
});

describe('sticky report ordering policy (network integration pending)', () => {
  const identity = { repository: 'o/r', workflow: 'ci.yml', job: 'evals', report: 'linux-suite' };
  const order = { runNumber: 12, attempt: 2 };
  const comment = { id: 5, authorId: 42, body: orderedBody(identity, order, 'report') };
  it('updates only exact identity and authenticated author', () => {
    expect(selectComment([], identity, order, 42)).toEqual({ action: 'create' });
    expect(selectComment([comment], identity, order, 42)).toEqual({ action: 'update', id: 5 });
    expect(selectComment([comment], identity, order, 43)).toEqual({ action: 'create' });
    expect(selectComment([comment], { ...identity, report: 'other' }, order, 42)).toEqual({ action: 'create' });
  });
  it('does not let late older runs or attempts replace a newer report', () => {
    expect(selectComment([comment], identity, { runNumber: 11, attempt: 99 }, 42)).toEqual({ action: 'stale' });
    expect(selectComment([comment], identity, { runNumber: 12, attempt: 1 }, 42)).toEqual({ action: 'stale' });
    expect(selectComment([comment], identity, { runNumber: 13, attempt: 1 }, 42)).toEqual({ action: 'update', id: 5 });
  });
  it('rejects invalid order, duplicate owned comments and malformed markers', () => {
    expect(() => orderedBody(identity, { runNumber: 0, attempt: 1 }, '')).toThrow();
    expect(() => selectComment([comment, comment], identity, order, 42)).toThrow(/Duplicate/);
    expect(() => selectComment([{ ...comment, body: `${commentMarker(identity)}\nno order` }], identity, order, 42)).toThrow(/metadata/);
  });
});
