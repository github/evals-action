import { isDeepStrictEqual } from 'node:util';
import type { WorkflowRunSource } from './workflow-run.js';

export type Count =
  | { kind: 'exact'; value: number; unit: string }
  | { kind: 'bounded'; minimum: number; maximum: number; unit: string; reason: string }
  | { kind: 'unknown' | 'not-applicable'; unit: string; reason: string };

// Action-owned display projection only. This is not a native plan or saved evidence schema.
export interface MatrixRow {
  eval: string;
  case: string;
  variant: string;
  model: string;
  repetitions: Count;
  workers: Count;
  timeout: Count;
  conditionalRetries: Count;
}
export interface ReportTokens {
  input?: number;
  output?: number;
  total: number;
}
export const maxFailureRows = 50;
export const maxFailureTrials = 20;
export interface ReportGroup {
  failures?: { stimulus: string; grader: string; trials: number[]; omitted?: number }[];
  omittedFailures?: number;
  identity: string;
  name?: string;
  model?: string;
  passed: boolean;
  trials: number;
  stimuliRun: number;
  stimuliTotal: number;
  skipped: number;
  overallScore?: number;
  threshold?: number;
  turns?: number;
  durationMs?: number;
  tokens?: ReportTokens;
}
export interface Report {
  schemaVersion: 2;
  reportId: string;
  repository: string;
  workflowRunId: number;
  workflowRunAttempt: number;
  sourceJob: string;
  selection: string;
  suite?: string;
  command: string;
  outcome: 'error' | 'not-run' | 'planned' | 'validated' | 'passed' | 'failed' | 'cancelled';
  completeness: 'complete' | 'partial' | 'unknown';
  revision: string;
  source?: WorkflowRunSource;
  category: 'configuration' | 'execution' | 'evidence' | 'dependency' | 'policy' | 'none';
  code: string;
  executed?: number;
  passed?: number;
  failed?: number;
  turns?: number;
  durationMs?: number;
  tokens?: ReportTokens;
  engine?: { version: string; sha256: string; dependencySha256?: string; lockSha256?: string };
  nativeRunId?: string;
  groups?: ReportGroup[];
}
export interface ReportExpectation {
  reportId: string | readonly string[];
  repository: string;
  workflowRunId: number;
  workflowRunAttempt: number;
  revision: string;
  source?: WorkflowRunSource;
}

export function escapeMarkdown(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\\`*_[\]{}()!|#~]/g, '\\$&').replace(/@/g, '&#64;').replace(/[\r\n]/g, ' ');
}

export function displayCount(count: Count): string {
  const unit = escapeMarkdown(count.unit);
  if (count.kind === 'exact') return `${count.value} ${unit}`;
  if (count.kind === 'bounded') return `${count.minimum}-${count.maximum} ${unit} (${escapeMarkdown(count.reason)})`;
  return `${count.kind}: ${unit} (${escapeMarkdown(count.reason)})`;
}

export function renderMatrix(rows: readonly MatrixRow[], completeness: Report['completeness']): string {
  const header = `## Resolved matrix (${completeness})\n\n| Eval | Case | Variant | Model | Repetitions | Workers | Timeout | Conditional retries |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n`;
  return header + rows.map((row) => `| ${[
    ...[row.eval, row.case, row.variant, row.model].map(escapeMarkdown),
    ...[row.repetitions, row.workers, row.timeout, row.conditionalRetries].map(displayCount),
  ].join(' | ')} |`).join('\n') + '\n\nTrials are not API calls or currency. Conditional retries are separate from base trials.\n';
}

export function formatScore(score?: number, threshold?: number): string {
  if (score === undefined) return '-';
  return threshold !== undefined ? `${score.toFixed(2)} (threshold ${threshold.toFixed(2)})` : score.toFixed(2);
}

export function formatDuration(durationMs?: number): string {
  return durationMs === undefined ? '-' : `${durationMs}ms`;
}

export function formatTokens(tokens?: ReportTokens): string {
  if (tokens === undefined) return '-';
  if (tokens.input !== undefined && tokens.output !== undefined) {
    return `${tokens.total} tokens (${tokens.input} in / ${tokens.output} out)`;
  }
  return `${tokens.total} tokens`;
}

export function hasQualityDetails(groups: readonly ReportGroup[] | undefined): boolean {
  return Boolean(groups?.some((group) =>
    group.overallScore !== undefined || group.turns !== undefined || group.durationMs !== undefined || group.tokens !== undefined));
}

export function renderQualitySection(
  heading: string, groups: readonly ReportGroup[], maxGroups = 25, maxBytes = 16_000,
): string {
  if (maxBytes <= 0 || groups.length === 0) return '';
  const hasScore = groups.some((group) => group.overallScore !== undefined);
  const header = hasScore
    ? `${heading}\n\n| Eval | Model | Verdict | Score | Turns | Duration | Tokens |\n| --- | --- | --- | --- | --- | --- | --- |\n`
    : `${heading}\n\n| Eval | Model | Verdict | Turns | Duration | Tokens |\n| --- | --- | --- | --- | --- | --- |\n`;
  const footer = '\n\nFurther groups are available in the structured artifact.';
  const footerBytes = Buffer.byteLength(footer, 'utf8');
  const limit = Math.min(groups.length, maxGroups);
  const rows: string[] = [];
  let usedBytes = Buffer.byteLength(header, 'utf8');
  for (let index = 0; index < limit; index++) {
    const group = groups[index]!;
    const groupName = escapeMarkdown(group.name ?? group.identity.slice(0, 12));
    const modelName = group.model ? escapeMarkdown(group.model) : '-';
    const verdict = group.trials === 0 ? 'not-run' : group.passed ? 'passed' : 'failed';
    const cells = [
      groupName, modelName, verdict,
      ...(hasScore ? [formatScore(group.overallScore, group.threshold)] : []),
      group.turns === undefined ? '-' : String(group.turns),
      formatDuration(group.durationMs),
      formatTokens(group.tokens),
    ];
    const row = `| ${cells.join(' | ')} |`;
    const rowBytes = Buffer.byteLength((rows.length ? '\n' : '') + row, 'utf8');
    const needsFooterAfterRow = index + 1 < groups.length;
    if (usedBytes + rowBytes + (needsFooterAfterRow ? footerBytes : 0) > maxBytes) break;
    rows.push(row);
    usedBytes += rowBytes;
  }
  if (rows.length === 0) {
    const fallback = `${heading}${footer}`;
    return Buffer.byteLength(fallback, 'utf8') <= maxBytes ? fallback : '';
  }
  const result = header + rows.join('\n') + (rows.length < groups.length ? footer : '');
  return Buffer.byteLength(result, 'utf8') <= maxBytes ? result : '';
}

export function classifyGroupTransition(baseline?: ReportGroup, candidate?: ReportGroup): string {
  if (!baseline) return 'added';
  if (!candidate) return 'removed';
  if (baseline.trials === 0 || candidate.trials === 0) return 'not-run';
  if (!baseline.passed && candidate.passed) return 'fixed';
  if (baseline.passed && !candidate.passed) return 'regressed';
  if (baseline.overallScore !== undefined && candidate.overallScore !== undefined) {
    const scoreDelta = candidate.overallScore - baseline.overallScore;
    if (scoreDelta >= 0.0005) return 'improved-score';
    if (scoreDelta <= -0.0005) return 'regressed';
  }
  if (baseline.trials === candidate.trials && baseline.tokens !== undefined && candidate.tokens !== undefined) {
    if (candidate.tokens.total < baseline.tokens.total) return 'reduced-tokens';
    if (candidate.tokens.total > baseline.tokens.total) return 'increased-tokens';
    if (baseline.tokens.output !== undefined && candidate.tokens.output !== undefined) {
      if (candidate.tokens.output < baseline.tokens.output) return 'reduced-tokens';
      if (candidate.tokens.output > baseline.tokens.output) return 'increased-tokens';
    }
  }
  return 'unchanged';
}

export function formatSignedCount(baseline?: number, candidate?: number): string {
  if (baseline === undefined || candidate === undefined) return '-';
  const delta = candidate - baseline;
  return delta > 0 ? `+${delta}` : `${delta}`;
}

export function formatScoreDelta(baseline?: number, candidate?: number): string {
  if (baseline === undefined || candidate === undefined) return '-';
  const delta = candidate - baseline;
  if (Math.abs(delta) < 0.0005) return '0.00';
  if (Math.abs(delta) < 0.005) return `${delta > 0 ? '+' : ''}${delta.toFixed(3)}`;
  return `${delta > 0 ? '+' : ''}${delta.toFixed(2)}`;
}

export function formatDurationDelta(baselineMs?: number, candidateMs?: number): string {
  if (baselineMs === undefined || candidateMs === undefined) return '-';
  const delta = candidateMs - baselineMs;
  if (delta === 0) return '0ms (0.0%)';
  const sign = delta > 0 ? '+' : '';
  const pct = baselineMs > 0 ? ` (${sign}${((delta / baselineMs) * 100).toFixed(1)}%)` : '';
  return `${sign}${delta}ms${pct}`;
}

export function formatTokenDelta(baselineTokens?: ReportTokens, candidateTokens?: ReportTokens): string {
  if (baselineTokens === undefined || candidateTokens === undefined) return '-';
  const delta = candidateTokens.total - baselineTokens.total;
  const sign = delta > 0 ? '+' : '';
  const pct = baselineTokens.total > 0 ? `${sign}${((delta / baselineTokens.total) * 100).toFixed(1)}%` : undefined;
  let outSuffix = '';
  if (baselineTokens.output !== undefined && candidateTokens.output !== undefined) {
    const outDelta = candidateTokens.output - baselineTokens.output;
    if (outDelta !== 0) {
      const outSign = outDelta > 0 ? '+' : '';
      const outPct = baselineTokens.output > 0 ? ` / ${outSign}${((outDelta / baselineTokens.output) * 100).toFixed(1)}%` : '';
      outSuffix = `${pct ? '; ' : ''}out: ${outSign}${outDelta}${outPct}`;
    }
  }
  const parens = pct || outSuffix ? ` (${pct ?? ''}${outSuffix})` : delta === 0 ? ' (0.0%)' : '';
  return `${sign}${delta} tokens${parens}`;
}

function formatGroupCell(group?: ReportGroup): string {
  if (!group) return '-';
  const verdict = group.trials === 0 ? 'not-run' : group.passed ? 'passed' : 'failed';
  return group.overallScore !== undefined ? `${verdict} (${group.overallScore.toFixed(2)})` : verdict;
}

export interface GroupVerdictEntry {
  key: string;
  name: string;
  baseGroup: ReportGroup | undefined;
  candGroup: ReportGroup | undefined;
  verdict: '✅ Ship' | '🛑 No ship' | '⚠️ Re-run';
  transition: string;
  changed: boolean;
  why: string;
}

export function classifyGroupVerdict(baseline: ReportGroup | undefined, candidate: ReportGroup | undefined): {
  verdict: '✅ Ship' | '🛑 No ship' | '⚠️ Re-run';
  transition: string;
  changed: boolean;
  why: string;
} {
  const transition = classifyGroupTransition(baseline, candidate);
  if (!candidate || candidate.trials === 0) {
    return {
      verdict: '⚠️ Re-run',
      transition,
      changed: true,
      why: !candidate ? 'Eval removed from candidate run' : 'No trials executed (not-run)',
    };
  }
  if (baseline && baseline.trials === 0 && candidate.passed) {
    return {
      verdict: '⚠️ Re-run',
      transition,
      changed: true,
      why: 'Baseline had no trials executed (not-run)',
    };
  }
  const ship = candidate.passed && transition !== 'regressed';
  const verdict = ship ? '✅ Ship' : '🛑 No ship';
  const changed = transition !== 'unchanged';
  const parts: string[] = [];
  if (baseline && baseline.trials === 0 && !candidate.passed) {
    parts.push('Failed in candidate (baseline not-run)');
  } else if (!candidate.passed) {
    if (transition === 'regressed' && baseline?.passed) parts.push('Regressed to failing');
    else if (transition === 'regressed') parts.push('Still failing (score regressed)');
    else if (transition === 'improved-score') parts.push('Still failing (score improved)');
    else if (transition === 'added') parts.push('New eval failing');
    else parts.push('Still failing');
  } else if (transition === 'fixed') {
    parts.push('Fixed failing eval');
  } else if (transition === 'regressed') {
    parts.push('Score regressed');
  } else if (transition === 'improved-score') {
    parts.push('Improved score');
  } else if (transition === 'reduced-tokens') {
    parts.push('Reduced token usage at parity');
  } else if (transition === 'increased-tokens') {
    parts.push('Increased token usage at parity');
  } else if (transition === 'added') {
    parts.push('New eval passing');
  } else {
    parts.push(`Passing (${candidate.stimuliRun}/${candidate.stimuliTotal} scenarios)`);
  }
  if (baseline?.overallScore !== undefined && candidate.overallScore !== undefined) {
    parts.push(`score ${baseline.overallScore.toFixed(2)} → ${candidate.overallScore.toFixed(2)} (${formatScoreDelta(baseline.overallScore, candidate.overallScore)})`);
  } else if (candidate.overallScore !== undefined) {
    parts.push(`score ${candidate.overallScore.toFixed(2)}`);
  }
  const sameTrials = baseline !== undefined && baseline.trials === candidate.trials;
  if (sameTrials && baseline?.tokens?.output !== undefined && candidate.tokens?.output !== undefined && baseline.tokens.output > 0) {
    const outDelta = candidate.tokens.output - baseline.tokens.output;
    if (outDelta !== 0) {
      const sign = outDelta > 0 ? '+' : '';
      const pct = ((outDelta / baseline.tokens.output) * 100).toFixed(1);
      parts.push(`${sign}${pct}% output tokens (${sign}${outDelta})`);
    }
  }
  if (sameTrials && baseline?.durationMs !== undefined && candidate.durationMs !== undefined && baseline.durationMs > 0) {
    const durDelta = candidate.durationMs - baseline.durationMs;
    if (durDelta !== 0) {
      const sign = durDelta > 0 ? '+' : '';
      const pct = ((durDelta / baseline.durationMs) * 100).toFixed(1);
      parts.push(`${sign}${pct}% duration`);
    }
  }
  return { verdict, transition, changed, why: parts.join(' · ') };
}

export function renderVerdictSummaryTable(
  baseline: Report | undefined, candidate: Report, maxGroups = 25, maxBytes = 16_000,
): { overallVerdict: '✅ Ship' | '🛑 No ship' | '⚠️ Re-run'; entries: GroupVerdictEntry[]; markdown: string } {
  const baseGroups = baseline?.groups ?? [];
  const candGroups = candidate.groups ?? [];
  const baseMap = new Map(baseGroups.map((group) => [group.identity, group]));
  const candMap = new Map(candGroups.map((group) => [group.identity, group]));
  const keys = [...new Set([...baseMap.keys(), ...candMap.keys()])];
  const baseIncomplete = baseline !== undefined && ['error', 'not-run', 'cancelled'].includes(baseline.outcome);
  const candIncomplete = ['error', 'not-run', 'cancelled'].includes(candidate.outcome);
  const severityOrder: Record<'🛑 No ship' | '⚠️ Re-run' | '✅ Ship', number> = {
    '🛑 No ship': 0,
    '⚠️ Re-run': 1,
    '✅ Ship': 2,
  };
  const entries: GroupVerdictEntry[] = keys
    .map((key) => {
      const baseGroup = baseMap.get(key);
      const candGroup = candMap.get(key);
      const name = escapeMarkdown((candGroup ?? baseGroup)!.name ?? (candGroup ?? baseGroup)!.identity.slice(0, 12));
      let { verdict, transition, changed, why } = classifyGroupVerdict(baseGroup, candGroup);
      if (verdict !== '🛑 No ship' && (baseIncomplete || candIncomplete)) {
        verdict = '⚠️ Re-run';
        changed = true;
        if (baseIncomplete && !baseGroup) why = 'Baseline did not complete';
        else if (candIncomplete) why = 'Candidate run did not complete';
      }
      return { key, name, baseGroup, candGroup, verdict, transition, changed, why };
    })
    .sort((a, b) => severityOrder[a.verdict] - severityOrder[b.verdict]);

  if (entries.length === 0) {
    const overallVerdict = candidate.outcome === 'failed'
      ? '🛑 No ship'
      : candidate.outcome === 'passed' && !baseIncomplete
        ? '✅ Ship'
        : '⚠️ Re-run';
    return { overallVerdict, entries, markdown: '' };
  }
  let hasNoShip = candidate.outcome === 'failed';
  let hasRerun = candIncomplete || baseIncomplete;
  for (const entry of entries) {
    if (entry.verdict === '🛑 No ship') hasNoShip = true;
    if (entry.verdict === '⚠️ Re-run') hasRerun = true;
  }
  const overallVerdict = hasNoShip ? '🛑 No ship' : hasRerun ? '⚠️ Re-run' : '✅ Ship';
  if (maxBytes <= 0) return { overallVerdict, entries, markdown: '' };
  const header = '| Skill | Verdict | Why |\n| --- | --- | --- |\n';
  const footer = '\n\nFurther groups are available in the structured artifact.';
  const footerBytes = Buffer.byteLength(footer, 'utf8');
  let usedBytes = Buffer.byteLength(header, 'utf8');
  const rows: string[] = [];
  const limit = Math.min(entries.length, maxGroups);
  for (let index = 0; index < limit; index++) {
    const entry = entries[index]!;
    const boldVerdict = entry.verdict.replace(/^(✅|🛑|⚠️)\s+(.*)$/u, '$1 **$2**');
    const row = `| **${entry.name}** | ${boldVerdict} | ${entry.why} |`;
    const rowBytes = Buffer.byteLength((rows.length ? '\n' : '') + row, 'utf8');
    const needsFooter = index + 1 < entries.length;
    if (usedBytes + rowBytes + (needsFooter ? footerBytes : 0) > maxBytes) break;
    rows.push(row);
    usedBytes += rowBytes;
  }
  const markdown = rows.length === 0
    ? ''
    : header + rows.join('\n') + (rows.length < entries.length ? footer : '');
  return { overallVerdict, entries, markdown };
}

export function renderComparisonSection(
  heading: string, baseline: Report, candidate: Report, maxGroups = 25, maxBytes = 16_000, overallVerdict?: string,
): string {
  if (maxBytes <= 0) return '';
  const hasGroupRegression = (baseline.groups ?? []).some((baseGroup) => {
    const candGroup = (candidate.groups ?? []).find((g) => g.identity === baseGroup.identity);
    return classifyGroupTransition(baseGroup, candGroup) === 'regressed';
  });
  const outcomeTransition = (baseline.outcome === 'passed' && candidate.outcome === 'failed') || hasGroupRegression
    ? 'regressed'
    : overallVerdict === '⚠️ Re-run'
      ? '⚠️ Re-run'
      : baseline.outcome === 'failed' && candidate.outcome === 'passed' && overallVerdict !== '🛑 No ship'
        ? 'fixed'
        : baseline.outcome === candidate.outcome ? 'unchanged' : `${baseline.outcome} -> ${candidate.outcome}`;
  const candidateOutcomeCell = overallVerdict ? `${candidate.outcome} (${overallVerdict})` : candidate.outcome;
  const hasBothGroups = baseline.groups !== undefined && candidate.groups !== undefined;
  const baseGroups = baseline.groups ?? [];
  const candGroups = candidate.groups ?? [];
  const baseMap = new Map(baseGroups.map((group) => [group.identity, group]));
  const candMap = new Map(candGroups.map((group) => [group.identity, group]));
  const keys = [...new Set([...baseMap.keys(), ...candMap.keys()])];
  const workloadsMatch = hasBothGroups &&
    baseline.selection === candidate.selection &&
    baseline.executed !== undefined && baseline.executed === candidate.executed &&
    baseGroups.length === candGroups.length &&
    keys.every((key) => {
      const b = baseMap.get(key), c = candMap.get(key);
      return b !== undefined && c !== undefined && b.trials === c.trials;
    });
  const summaryTable =
    `${heading}\n\n` +
    '| Metric | Baseline | Candidate | Delta |\n| --- | --- | --- | --- |\n' +
    `| Outcome | ${baseline.outcome} | ${candidateOutcomeCell} | ${outcomeTransition} |\n` +
    `| Passed | ${baseline.passed ?? '-'} | ${candidate.passed ?? '-'} | ${formatSignedCount(baseline.passed, candidate.passed)} |\n` +
    `| Failed | ${baseline.failed ?? '-'} | ${candidate.failed ?? '-'} | ${formatSignedCount(baseline.failed, candidate.failed)} |\n` +
    `| Turns | ${baseline.turns ?? '-'} | ${candidate.turns ?? '-'} | ${workloadsMatch ? formatSignedCount(baseline.turns, candidate.turns) : '-'} |\n` +
    `| Duration | ${formatDuration(baseline.durationMs)} | ${formatDuration(candidate.durationMs)} | ${workloadsMatch ? formatDurationDelta(baseline.durationMs, candidate.durationMs) : '-'} |\n` +
    `| Tokens | ${formatTokens(baseline.tokens)} | ${formatTokens(candidate.tokens)} | ${workloadsMatch ? formatTokenDelta(baseline.tokens, candidate.tokens) : '-'} |`;
  if (Buffer.byteLength(summaryTable, 'utf8') > maxBytes) return '';
  if (!hasBothGroups || (baseGroups.length === 0 && candGroups.length === 0)) return summaryTable;
  const hasScore = baseGroups.some((group) => group.overallScore !== undefined) ||
    candGroups.some((group) => group.overallScore !== undefined);
  const groupHeader = hasScore
    ? '\n\n| Eval | Baseline | Candidate | Score Delta | Turns Delta | Duration Delta | Token Delta | Transition |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n'
    : '\n\n| Eval | Baseline | Candidate | Turns Delta | Duration Delta | Token Delta | Transition |\n| --- | --- | --- | --- | --- | --- | --- |\n';
  const footer = '\n\nFurther groups are available in the structured artifact.';
  const footerBytes = Buffer.byteLength(footer, 'utf8');
  let usedBytes = Buffer.byteLength(summaryTable + groupHeader, 'utf8');
  if (usedBytes > maxBytes) return summaryTable;
  const limit = Math.min(keys.length, maxGroups);
  const rows: string[] = [];
  for (let index = 0; index < limit; index++) {
    const key = keys[index]!;
    const baseGroup = baseMap.get(key);
    const candGroup = candMap.get(key);
    const displayName = escapeMarkdown((candGroup ?? baseGroup)!.name ?? (candGroup ?? baseGroup)!.identity.slice(0, 12));
    const sameTrials = baseGroup !== undefined && candGroup !== undefined && baseGroup.trials === candGroup.trials;
    const cells = [
      displayName, formatGroupCell(baseGroup), formatGroupCell(candGroup),
      ...(hasScore ? [formatScoreDelta(baseGroup?.overallScore, candGroup?.overallScore)] : []),
      sameTrials ? formatSignedCount(baseGroup?.turns, candGroup?.turns) : '-',
      sameTrials ? formatDurationDelta(baseGroup?.durationMs, candGroup?.durationMs) : '-',
      sameTrials ? formatTokenDelta(baseGroup?.tokens, candGroup?.tokens) : '-',
      classifyGroupTransition(baseGroup, candGroup),
    ];
    const row = `| ${cells.join(' | ')} |`;
    const rowBytes = Buffer.byteLength((rows.length ? '\n' : '') + row, 'utf8');
    const needsFooterAfterRow = index + 1 < keys.length;
    if (usedBytes + rowBytes + (needsFooterAfterRow ? footerBytes : 0) > maxBytes) break;
    rows.push(row);
    usedBytes += rowBytes;
  }
  if (rows.length === 0) return summaryTable;
  const result = summaryTable + groupHeader + rows.join('\n') + (rows.length < keys.length ? footer : '');
  return Buffer.byteLength(result, 'utf8') <= maxBytes ? result : summaryTable;
}

function renderFailures(groups: ReportGroup[], budget = 12_000): string {
  let body = '';
  let omitted = 0;
  for (const group of groups) {
    omitted += group.omittedFailures ?? 0;
    let previous = '';
    for (const failure of group.failures ?? []) {
      const { stimulus, grader, trials } = failure;
      const model = group.model ? ` (${escapeMarkdown(group.model)})` : '';
      const heading = previous === stimulus ? '' :
        `- **${escapeMarkdown(group.name ?? group.identity.slice(0, 12))}${model} / ${escapeMarkdown(stimulus)}**\n`;
      const row = heading + `  - ${escapeMarkdown(grader)}: trial${trials.length === 1 ? '' : 's'} ${trials.join(', ')}` +
        (failure.omitted ? ` (${failure.omitted} more trials omitted)` : '') + '\n';
      if (Buffer.byteLength(body + row) > budget) { omitted++; continue; }
      body += row;
      previous = stimulus;
    }
  }
  return body || omitted ? `### Failed graders\n\n${body}` +
    (omitted ? `\n${omitted} more grader rows omitted.\n` : '') + '\n' : '';
}

export function renderSummary(report: Report, baseline?: Report): string {
  const metrics = [
    ...(report.turns !== undefined ? [`Turns: ${report.turns}.`] : []),
    ...(report.durationMs !== undefined ? [`Duration: ${report.durationMs}ms.`] : []),
    ...(report.tokens !== undefined ? [
      report.tokens.input !== undefined && report.tokens.output !== undefined
        ? `Tokens: ${report.tokens.total} (${report.tokens.input} in / ${report.tokens.output} out).`
        : `Tokens: ${report.tokens.total}.`,
    ] : []),
  ].join(' ');
  const comparison = baseline ? renderComparisonSection('## Baseline vs. Candidate comparison', baseline, report) : '';
  return `# Evals: ${report.outcome}\n\n` +
    `Command: ${escapeMarkdown(report.command)}. Plan: ${report.completeness}.\n\n` +
    (report.suite ? `Suite: ${escapeMarkdown(report.suite)}.\n\n` : '') +
    `Revision: ${escapeMarkdown(report.revision)}\n\n` +
    `Category: ${report.category}. Diagnostic: ${escapeMarkdown(report.code)}.\n\n` +
    (report.executed === undefined ? 'Executed: unknown.\n' : `Executed: ${report.executed}.\n`) +
    (metrics ? `\n${metrics}\n` : '') +
    (report.outcome === 'not-run' ? '\n**Not an evaluation pass. A nonblocking not-run step can satisfy branch protection.**\n' : '') +
    (report.engine ? `\nVally: ${escapeMarkdown(report.engine.version)}. Executable SHA-256: ${escapeMarkdown(report.engine.sha256)}.\n` : '') +
    (report.groups?.length ? '\n| Eval | Trials executed | Stimuli run | Skipped | Native verdict |\n| --- | --- | --- | --- | --- |\n' +
      report.groups.slice(0, 100).map((group) => `| ${escapeMarkdown(group.name ?? group.identity.slice(0, 12))} | ${group.trials} | ${group.stimuliRun} | ${group.skipped} | ${group.trials === 0 ? 'not-run' : group.passed ? 'passed' : 'failed'} |`).join('\n') +
      (report.groups.length > 100 ? `\n\n${report.groups.length - 100} further groups are available in the structured artifact.` : '') + '\n' : '') +
    renderFailures(report.groups ?? []) +
    (report.groups && hasQualityDetails(report.groups)
      ? '\n' + renderQualitySection('## Quality and token usage', report.groups) + '\n'
      : '') +
    (comparison ? '\n' + comparison + '\n' : '');
}

export interface ReportEvidence {
  report: Report;
  artifactId?: number;
}

export interface RenderReportOptions {
  runUrl: string;
  artifactId?: number;
  companion?: ReportEvidence;
  baseline?: ReportEvidence;
}

export function renderReport(
  report: Report, { artifactId, companion, baseline, runUrl }: RenderReportOptions,
): string {
  const lint = companion?.report ?? (report.command === 'lint' ? report : undefined);
  const evaluation = report.command === 'run' ? report : undefined;
  const status = evaluation?.outcome ?? lint?.outcome ?? report.outcome;
  const rows = evaluation?.groups ?? [];
  const suite = evaluation?.suite;
  const maxEvalRows = baseline ? 25 : 100;
  const detailsBody =
    (suite ? `**Suite:** ${escapeMarkdown(suite)}\n\n` : evaluation ? '**Selection:** Native eval paths or tags\n\n' : '') +
    (lint ? `**Lint:** ${lint.outcome}${lint.outcome === 'validated' ? ' (no model execution)' : ` - ${escapeMarkdown(lint.code)}`}` +
      ((companion?.artifactId ?? artifactId) !== undefined ? ` - [Evidence](${runUrl}/artifacts/${companion?.artifactId ?? artifactId})` : '') + '\n\n' : '') +
    (evaluation ? `**Run:** ${evaluation.outcome} - ${evaluation.executed ?? 'unknown'} ${evaluation.executed === 1 ? 'trial' : 'trials'}` +
      (artifactId !== undefined ? ` - [Evidence](${runUrl}/artifacts/${artifactId})` : '') + '\n\n' +
      (baseline ? `**Baseline:** ${baseline.report.outcome} - ${baseline.report.executed ?? 'unknown'} ${baseline.report.executed === 1 ? 'trial' : 'trials'}` +
        (baseline.artifactId !== undefined ? ` - [Evidence](${runUrl}/artifacts/${baseline.artifactId})` : '') + '\n\n' : '') +
      (['error', 'failed', 'cancelled'].includes(evaluation.outcome) ? `Diagnostic: ${escapeMarkdown(evaluation.code)}.\n\n` : '') +
      (evaluation.outcome === 'not-run' ? '**Not an evaluation pass.**\n\n' : '') +
      (rows.length ? '| Eval | Trials | Result |\n| --- | ---: | --- |\n' +
        rows.slice(0, maxEvalRows).map((group) =>
          `| ${escapeMarkdown(group.name ?? group.identity.slice(0, 12))} | ${group.trials} | ${group.trials ? group.passed ? 'passed' : 'failed' : 'not-run'} |`,
        ).join('\n') + '\n\n' +
        (rows.length > maxEvalRows ? `${rows.length - maxEvalRows} further groups are in the structured artifact.\n\n` : '') : '') : '');
  if (!evaluation) return `# Evals: ${status}\n\n${detailsBody}`;
  if (!baseline) {
    let output = `# Evals: ${status}\n\n${detailsBody}`;
    output += renderFailures(rows, Math.min(12_000, 56_000 - Buffer.byteLength(output)));
    if (rows.length && hasQualityDetails(rows)) {
      const maxQualityBytes = Math.min(16_000, Math.max(0, 57_500 - Buffer.byteLength(output, 'utf8')));
      const quality = renderQualitySection('### Quality & token summary', rows, 25, maxQualityBytes);
      if (quality) output = `${output}${quality}\n\n`;
    }
    return output;
  }

  const { overallVerdict, markdown: verdictTable } = renderVerdictSummaryTable(baseline.report, evaluation, 25);
  let header = `# Evals: ${overallVerdict} (${status})\n\n` +
    (verdictTable ? `${verdictTable}\n\n` : '') +
    (['error', 'failed', 'cancelled'].includes(evaluation.outcome) ? `Diagnostic: ${escapeMarkdown(evaluation.code)}.\n\n` : '') +
    (evaluation.outcome === 'not-run' ? '**Not an evaluation pass.**\n\n' : '');

  header += renderFailures(rows, Math.min(12_000, 55_000 - Buffer.byteLength(header + detailsBody)));
  let telemetry = detailsBody;
  if (rows.length && hasQualityDetails(rows)) {
    const maxQualityBytes = Math.min(16_000, Math.max(0, 56_000 - Buffer.byteLength(header + telemetry, 'utf8')));
    const quality = renderQualitySection('### Quality & token summary', rows, 25, maxQualityBytes);
    if (quality) telemetry = `${telemetry}${quality}\n\n`;
  }
  const maxComparisonBytes = Math.min(16_000, Math.max(0, 56_000 - Buffer.byteLength(header + telemetry, 'utf8')));
  const comparison = renderComparisonSection('### Baseline vs. Candidate comparison', baseline.report, evaluation, 25, maxComparisonBytes, overallVerdict);
  if (comparison) telemetry = `${telemetry}${comparison}\n\n`;

  return `${header}<details>\n<summary>📊 <strong>Telemetry, token deltas &amp; run evidence</strong></summary>\n\n${telemetry.trim()}\n\n</details>\n\n`;
}

export function renderRunDiagnostics(report: Report): string {
  const metrics = [
    ...(report.turns !== undefined ? [`Turns: ${report.turns}.`] : []),
    ...(report.durationMs !== undefined ? [`Duration: ${report.durationMs}ms.`] : []),
    ...(report.tokens !== undefined ? [
      report.tokens.input !== undefined && report.tokens.output !== undefined
        ? `Tokens: ${report.tokens.total} (${report.tokens.input} in / ${report.tokens.output} out).`
        : `Tokens: ${report.tokens.total}.`,
    ] : []),
  ].join(' ');
  return '<details>\n<summary>Run diagnostics</summary>\n\n' +
    '| Field | Value |\n| --- | --- |\n' +
    `| Command | ${escapeMarkdown(report.command)} |\n` +
    `| Plan completeness | ${report.completeness} |\n` +
    `| Revision | ${escapeMarkdown(report.revision)} |\n` +
    (report.source ? `| Trusted workflow revision | ${report.source.trustedWorkflowSha} |\n` +
      `| Source workflow | ${escapeMarkdown(report.source.workflow)} (run ${report.source.runId}, attempt ${report.source.attempt}) |\n` +
      `| Source head | ${report.source.head} |\n` +
      (report.source.pullNumber ? `| Source PR | #${report.source.pullNumber} |\n` : '') +
      // A recorded base is verified only as the first parent of a known merge revision.
      (report.revision !== 'unknown' && report.source.baseRef && report.source.base
        ? `| Verified base | ${escapeMarkdown(report.source.baseRef)} at ${report.source.base} |\n` : '') : '') +
    `| Category | ${report.category} |\n` +
    `| Diagnostic | ${escapeMarkdown(report.code)} |\n` +
    `| Executed | ${report.executed ?? 'unknown'} |\n` +
    (metrics ? `| Metrics | ${escapeMarkdown(metrics)} |\n` : '') +
    (report.outcome === 'not-run' ? '| Evaluation status | Not an evaluation pass; a nonblocking not-run step can satisfy branch protection. |\n' : '') +
    (report.engine ? `| Vally version | ${escapeMarkdown(report.engine.version)} |\n| Executable SHA-256 | ${escapeMarkdown(report.engine.sha256)} |\n` : '') +
    '</details>\n\n';
}

function serializeTokens(tokens: ReportTokens): ReportTokens {
  return {
    ...(tokens.input !== undefined && tokens.output !== undefined
      ? { input: tokens.input, output: tokens.output }
      : {}),
    total: tokens.total,
  };
}

// Explicit projection excludes arbitrary runner JSON, paths, prompts and diagnostics.
export function structuredReport(report: Report): string {
  const hasExecutedTrials = (report.executed ?? 0) > 0;
  const serialize = (includeGroupMetrics: boolean, includeGroupNames = true) => JSON.stringify({
    schemaVersion: 2, reportId: report.reportId, repository: report.repository,
    workflowRunId: report.workflowRunId, workflowRunAttempt: report.workflowRunAttempt,
    sourceJob: report.sourceJob, selection: report.selection,
    ...(report.suite ? { suite: report.suite } : {}),
    command: report.command, outcome: report.outcome, completeness: report.completeness,
    revision: report.revision, category: report.category, code: report.code,
    ...(report.source && { source: report.source }),
    ...(report.executed !== undefined ? { executed: report.executed } : {}),
    ...(report.passed !== undefined ? { passed: report.passed } : {}),
    ...(report.failed !== undefined ? { failed: report.failed } : {}),
    ...(hasExecutedTrials && report.turns !== undefined ? { turns: report.turns } : {}),
    ...(hasExecutedTrials && report.durationMs !== undefined ? { durationMs: report.durationMs } : {}),
    ...(hasExecutedTrials && report.tokens !== undefined ? { tokens: serializeTokens(report.tokens) } : {}),
    ...(report.engine ? { engine: {
      version: report.engine.version, sha256: report.engine.sha256,
      dependencySha256: report.engine.dependencySha256, lockSha256: report.engine.lockSha256,
    } } : {}),
    ...(report.nativeRunId ? { nativeRunId: report.nativeRunId } : {}),
    ...(report.groups ? { groups: report.groups.map(({
      identity, name, model, passed, trials, stimuliRun, stimuliTotal, skipped, failures, omittedFailures,
      overallScore, threshold, turns, durationMs, tokens,
    }) => ({
      identity,
      ...(failures ? { failures: failures.map(({ stimulus, grader, trials, omitted }) => ({
        stimulus, grader, trials, omitted,
      })) } : {}),
      ...(omittedFailures ? { omittedFailures } : {}),
      ...(includeGroupNames && name ? { name } : {}),
      ...(includeGroupNames && model ? { model } : {}),
      passed,
      trials,
      stimuliRun,
      stimuliTotal,
      skipped,
      ...(includeGroupMetrics && trials > 0 && overallScore !== undefined ? { overallScore } : {}),
      ...(includeGroupMetrics && trials > 0 && threshold !== undefined ? { threshold } : {}),
      ...(includeGroupMetrics && trials > 0 && turns !== undefined ? { turns } : {}),
      ...(includeGroupMetrics && trials > 0 && durationMs !== undefined ? { durationMs } : {}),
      ...(includeGroupMetrics && trials > 0 && tokens !== undefined ? { tokens: serializeTokens(tokens) } : {}),
    })) } : {}),
  }, null, 2) + '\n';
  const full = serialize(true, true);
  if (Buffer.byteLength(full, 'utf8') <= 1_000_000 || !report.groups) return full;
  const withoutMetrics = serialize(false, true);
  return Buffer.byteLength(withoutMetrics, 'utf8') <= 1_000_000 ? withoutMetrics : serialize(false, false);
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Structured report must be an object.');
  return value as Record<string, unknown>;
}

function string(value: unknown, name: string, pattern?: RegExp): string {
  if (typeof value !== 'string' || !value || (pattern && !pattern.test(value))) throw new Error(`Invalid structured report ${name}.`);
  return value;
}

function count(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid structured report ${name}.`);
  return value;
}

function positive(value: unknown, name: string): number {
  const result = count(value, name);
  if (result < 1) throw new Error(`Invalid structured report ${name}.`);
  return result;
}

function workflowRunSource(value: unknown): WorkflowRunSource {
  const raw = record(value);
  const allowed = new Set(['workflow', 'runId', 'attempt', 'head', 'pullNumber', 'baseRef', 'base', 'trustedWorkflowSha']);
  if (Object.keys(raw).some((key) => !allowed.has(key))) throw new Error('Invalid structured report source.');
  const source: WorkflowRunSource = {
    workflow: string(raw.workflow, 'source.workflow', /^\.github\/workflows\/[^/\\]+\.ya?ml$/u),
    runId: positive(raw.runId, 'source.runId'),
    attempt: positive(raw.attempt, 'source.attempt'),
    head: string(raw.head, 'source.head', /^[a-f0-9]{40}$/),
    trustedWorkflowSha: string(raw.trustedWorkflowSha, 'source.trustedWorkflowSha', /^[a-f0-9]{40}$/),
  };
  const pullNumber = raw.pullNumber === undefined ? undefined : positive(raw.pullNumber, 'source.pullNumber');
  const baseRef = raw.baseRef === undefined ? undefined : string(raw.baseRef, 'source.baseRef');
  const base = raw.base === undefined ? undefined : string(raw.base, 'source.base', /^[a-f0-9]{40}$/);
  if ((pullNumber !== undefined) !== (baseRef !== undefined) || (pullNumber !== undefined) !== (base !== undefined)) {
    throw new Error('Invalid structured report source.');
  }
  if (pullNumber !== undefined && baseRef !== undefined && base !== undefined) {
    source.pullNumber = pullNumber;
    source.baseRef = baseRef;
    source.base = base;
  }
  return source;
}

function unitScore(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`Invalid structured report ${name}.`);
  }
  return value;
}

function parseTokens(value: unknown, name: string): ReportTokens {
  const raw = record(value);
  if (Object.keys(raw).some((key) => !['input', 'output', 'total'].includes(key))) {
    throw new Error(`Invalid structured report ${name}.`);
  }
  const total = count(raw.total, `${name}.total`);
  const input = raw.input === undefined ? undefined : count(raw.input, `${name}.input`);
  const output = raw.output === undefined ? undefined : count(raw.output, `${name}.output`);
  if ((input === undefined) !== (output === undefined) ||
      (input !== undefined && output !== undefined && input + output > total)) {
    throw new Error(`Invalid structured report ${name}.`);
  }
  return {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    total,
  };
}

function tokensEqual(left: ReportTokens | undefined, right: ReportTokens | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.total === right.total && left.input === right.input && left.output === right.output;
}

function parseFailures(value: unknown, trials: number): NonNullable<ReportGroup['failures']> {
  if (!Array.isArray(value) || !value.length || value.length > maxFailureRows) throw new Error('Invalid grader rows.');
  return value.map(entry => {
    const row = record(entry);
    const stimulus = string(row.stimulus, 'stimulus');
    const grader = string(row.grader, 'grader');
    const omitted = row.omitted === undefined ? 0 : positive(row.omitted, 'omitted');
    if (Object.keys(row).some(key => !['stimulus', 'grader', 'trials', 'omitted'].includes(key)) ||
        !stimulus.trim() || stimulus.length > 256 || /[\r\n]/.test(stimulus) ||
        !/^(?:[a-z0-9][a-z0-9-]{0,59}|[\w.-]{1,128} \([1-9]\d{0,15}\))$/.test(grader) ||
        !Array.isArray(row.trials) || !row.trials.length || row.trials.length > maxFailureTrials ||
        row.trials.length + omitted > trials) throw new Error('Invalid grader row.');
    const numbers = row.trials.map(n => positive(n, 'trial'));
    if (numbers.some((n, i) => i > 0 && n <= numbers[i - 1]!)) throw new Error('Invalid grader trial order.');
    return { stimulus, grader, trials: numbers, ...(omitted ? { omitted } : {}) };
  });
}

export function parseStructuredReport(text: string, expected: ReportExpectation): Report {
  if (Buffer.byteLength(text, 'utf8') > 1_000_000) throw new Error('Structured report exceeds maximum size.');
  let raw: Record<string, unknown>;
  try { raw = record(JSON.parse(text)); } catch { throw new Error('Malformed Evals Action structured report.'); }
  const allowed = new Set([
    'schemaVersion', 'reportId', 'repository', 'workflowRunId', 'workflowRunAttempt', 'sourceJob', 'selection',
    'command', 'outcome', 'completeness', 'revision', 'category', 'code', 'executed', 'passed', 'failed',
    'turns', 'durationMs', 'tokens', 'engine', 'nativeRunId', 'groups', 'suite', 'source',
  ]);
  if (Object.keys(raw).some((key) => !allowed.has(key))) throw new Error('Structured report contains unsupported fields.');
  if (raw.schemaVersion !== 2) throw new Error('Unsupported Evals Action structured report version.');
  const reportId = string(raw.reportId, 'reportId', /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
  const repository = string(raw.repository, 'repository', /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);
  const workflowRunId = positive(raw.workflowRunId, 'workflowRunId');
  const workflowRunAttempt = positive(raw.workflowRunAttempt, 'workflowRunAttempt');
  const revision = string(raw.revision, 'revision', /^(?:[a-f0-9]{40}|unknown)$/);
  const source = raw.source === undefined ? undefined : workflowRunSource(raw.source);
  const missingSourceForEarlyError = revision === 'unknown' && raw.outcome === 'error' && source === undefined;
  const sourceMatches = source === undefined
    ? expected.source === undefined
    : expected.source !== undefined &&
      (source.pullNumber !== undefined) === (expected.source.pullNumber !== undefined) &&
      Object.entries(expected.source).every(([key, value]) =>
        isDeepStrictEqual(source[key as keyof WorkflowRunSource], value));
  if (!(typeof expected.reportId === 'string' ? reportId === expected.reportId : expected.reportId.includes(reportId)) ||
      repository !== expected.repository ||
      workflowRunId !== expected.workflowRunId || workflowRunAttempt !== expected.workflowRunAttempt ||
      (expected.revision !== 'unknown' && revision !== 'unknown' && revision !== expected.revision) ||
      (!missingSourceForEarlyError && !sourceMatches)) {
    throw new Error('Structured report identity does not match the current workflow.');
  }
  const command = string(raw.command, 'command');
  if (command !== 'lint' && command !== 'run') throw new Error('Structured report command is not reportable.');
  const suite = raw.suite === undefined ? undefined : string(raw.suite, 'suite');
  if (suite !== undefined && (command !== 'run' || suite.length > 256 || /[\r\n]/.test(suite))) {
    throw new Error('Invalid structured report suite.');
  }
  const outcomes: Report['outcome'][] = ['error', 'not-run', 'validated', 'passed', 'failed', 'cancelled'];
  const outcome = string(raw.outcome, 'outcome') as Report['outcome'];
  if (!outcomes.includes(outcome)) throw new Error('Invalid structured report outcome.');
  if (revision === 'unknown' && outcome !== 'error') {
    throw new Error('A non-error structured report requires a checkout revision.');
  }
  const completeness = string(raw.completeness, 'completeness') as Report['completeness'];
  if (!['complete', 'partial', 'unknown'].includes(completeness)) throw new Error('Invalid structured report completeness.');
  const category = string(raw.category, 'category') as Report['category'];
  if (!['configuration', 'execution', 'evidence', 'dependency', 'policy', 'none'].includes(category)) {
    throw new Error('Invalid structured report category.');
  }
  const optionalCount = (name: 'executed' | 'passed' | 'failed' | 'turns' | 'durationMs') =>
    raw[name] === undefined ? undefined : count(raw[name], name);
  const executed = optionalCount('executed');
  const passed = optionalCount('passed');
  const failed = optionalCount('failed');
  const turns = optionalCount('turns');
  const durationMs = optionalCount('durationMs');
  const tokens = raw.tokens === undefined ? undefined : parseTokens(raw.tokens, 'tokens');
  if ((turns !== undefined || durationMs !== undefined || tokens !== undefined) && (!executed || executed < 1)) {
    throw new Error('Structured report metrics require executed trials.');
  }
  if (outcome === 'passed' && (!(executed && executed > 0) || failed !== 0)) throw new Error('Inconsistent passing structured report.');
  if (outcome === 'failed' && (!(failed && failed > 0) || !(executed && executed > 0))) throw new Error('Inconsistent failed structured report.');
  if (outcome === 'not-run' && executed !== 0) throw new Error('Inconsistent not-run structured report.');
  if (outcome === 'validated' && (command !== 'lint' || executed !== 0)) throw new Error('Inconsistent lint structured report.');
  let engine: Report['engine'];
  if (raw.engine !== undefined) {
    const value = record(raw.engine);
    if (Object.keys(value).some((key) => !['version', 'sha256', 'dependencySha256', 'lockSha256'].includes(key))) {
      throw new Error('Structured report engine contains unsupported fields.');
    }
    engine = {
      version: string(value.version, 'engine.version'),
      sha256: string(value.sha256, 'engine.sha256', /^[a-f0-9]{64}$/),
      ...(value.dependencySha256 !== undefined
        ? { dependencySha256: string(value.dependencySha256, 'engine.dependencySha256', /^[a-f0-9]{64}$/) } : {}),
      ...(value.lockSha256 !== undefined
        ? { lockSha256: string(value.lockSha256, 'engine.lockSha256', /^[a-f0-9]{64}$/) } : {}),
    };
  }
  let groups: Report['groups'];
  if (raw.groups !== undefined) {
    if (!Array.isArray(raw.groups) || raw.groups.length > 1000) throw new Error('Invalid structured report groups.');
    let failureRows = 0;
    groups = raw.groups.map((entry) => {
      const value = record(entry);
      if (Object.keys(value).some((key) => ![
        'identity', 'name', 'model', 'passed', 'trials', 'stimuliRun', 'stimuliTotal', 'skipped',
        'overallScore', 'threshold', 'turns', 'durationMs', 'tokens', 'failures', 'omittedFailures',
      ].includes(key)) || typeof value.passed !== 'boolean') throw new Error('Invalid structured report group.');
      const name = value.name === undefined ? undefined : string(value.name, 'group.name');
      if (name !== undefined && (name.length > 256 || /[\r\n]/.test(name))) {
        throw new Error('Invalid structured report group name.');
      }
      const model = value.model === undefined ? undefined : string(value.model, 'group.model');
      if (model !== undefined && (model.length > 128 || /[\r\n]/.test(model))) {
        throw new Error('Invalid structured report group model.');
      }
      const trials = count(value.trials, 'group.trials');
      const failures = value.failures === undefined ? undefined : parseFailures(value.failures, trials);
      const omittedFailures = value.omittedFailures === undefined ? 0 : positive(value.omittedFailures, 'omittedFailures');
      failureRows += failures?.length ?? 0;
      if (failureRows > maxFailureRows || ((failures || omittedFailures) && (value.passed || !trials))) {
        throw new Error('Invalid structured report grader failures.');
      }
      const stimuliRun = count(value.stimuliRun, 'group.stimuliRun');
      const stimuliTotal = count(value.stimuliTotal, 'group.stimuliTotal');
      const skipped = count(value.skipped, 'group.skipped');
      if (stimuliRun > trials ||
          ((trials === 0) !== (stimuliRun === 0)) ||
          stimuliRun + skipped > stimuliTotal) {
        throw new Error('Inconsistent structured report group counts.');
      }
      const overallScore = value.overallScore === undefined ? undefined : unitScore(value.overallScore, 'group.overallScore');
      const threshold = value.threshold === undefined ? undefined : unitScore(value.threshold, 'group.threshold');
      if ((overallScore === undefined) !== (threshold === undefined)) {
        throw new Error('Invalid structured report group scoring.');
      }
      const groupTurns = value.turns === undefined ? undefined : count(value.turns, 'group.turns');
      const groupDurationMs = value.durationMs === undefined ? undefined : count(value.durationMs, 'group.durationMs');
      const groupTokens = value.tokens === undefined ? undefined : parseTokens(value.tokens, 'group.tokens');
      if (trials === 0 && (overallScore !== undefined || threshold !== undefined || groupTurns !== undefined || groupDurationMs !== undefined || groupTokens !== undefined)) {
        throw new Error('Structured report group with zero trials cannot include execution metrics.');
      }
      return {
        identity: string(value.identity, 'group.identity', /^[a-f0-9]{64}$/),
        ...(failures ? { failures } : {}),
        ...(omittedFailures ? { omittedFailures } : {}),
        ...(name ? { name } : {}),
        ...(model ? { model } : {}),
        passed: value.passed,
        trials,
        stimuliRun, stimuliTotal, skipped,
        ...(overallScore !== undefined ? { overallScore } : {}),
        ...(threshold !== undefined ? { threshold } : {}),
        ...(groupTurns !== undefined ? { turns: groupTurns } : {}),
        ...(groupDurationMs !== undefined ? { durationMs: groupDurationMs } : {}),
        ...(groupTokens !== undefined ? { tokens: groupTokens } : {}),
      };
    });
  }
  if (groups !== undefined) {
    const groupExecuted = groups.reduce((total, group) => total + group.trials, 0);
    const groupPassed = groups.filter((group) => group.trials > 0 && group.passed).length;
    const groupFailed = groups.filter((group) => group.trials > 0 && !group.passed).length;
    if (executed !== groupExecuted ||
        (passed !== undefined && passed !== groupPassed) ||
        (failed !== undefined && failed !== groupFailed)) {
      throw new Error('Structured report totals contradict native group evidence.');
    }
    const executedGroups = groups.filter((group) => group.trials > 0);
    const hasGroupTurns = executedGroups.some((group) => group.turns !== undefined);
    const expectedTurns = hasGroupTurns && executedGroups.every((group) => group.turns !== undefined)
      ? executedGroups.reduce((total, group) => total + group.turns!, 0)
      : undefined;
    const hasGroupDuration = executedGroups.some((group) => group.durationMs !== undefined);
    const expectedDurationMs = hasGroupDuration && executedGroups.every((group) => group.durationMs !== undefined)
      ? executedGroups.reduce((total, group) => total + group.durationMs!, 0)
      : undefined;
    const hasGroupTokens = executedGroups.some((group) => group.tokens !== undefined);
    const expectedTokens: ReportTokens | undefined = hasGroupTokens && executedGroups.every((group) => group.tokens !== undefined)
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
    if ((hasGroupTurns && turns !== expectedTurns) ||
        (hasGroupDuration && durationMs !== expectedDurationMs) ||
        (hasGroupTokens && !tokensEqual(tokens, expectedTokens))) {
      throw new Error('Structured report metrics contradict native group evidence.');
    }
    if ((outcome === 'passed' && (groupExecuted === 0 || groupFailed !== 0 || passed !== groupPassed)) ||
        (outcome === 'failed' && (groupFailed === 0 || failed !== groupFailed)) ||
        (outcome === 'not-run' && groupExecuted !== 0)) {
      throw new Error('Structured report outcome contradicts native group evidence.');
    }
  } else if (outcome === 'passed' || outcome === 'failed' || outcome === 'not-run') {
    throw new Error('Terminal native outcomes require group evidence.');
  }
  if (revision === 'unknown' && (engine !== undefined || raw.nativeRunId !== undefined ||
      (groups?.length ?? 0) > 0 || [executed, passed, failed].some((value) => value !== undefined && value > 0))) {
    throw new Error('Native evidence requires a checkout revision.');
  }
  return {
    schemaVersion: 2, reportId, repository, workflowRunId, workflowRunAttempt,
    sourceJob: string(raw.sourceJob, 'sourceJob', /^[A-Za-z0-9_.-]+$/),
    selection: string(raw.selection, 'selection', /^[a-f0-9]{64}$/),
    ...(suite ? { suite } : {}),
    command, outcome, completeness, revision, category,
    ...(source && { source }),
    code: string(raw.code, 'code', /^[a-z0-9-]+$/),
    ...(executed !== undefined ? { executed } : {}), ...(passed !== undefined ? { passed } : {}),
    ...(failed !== undefined ? { failed } : {}),
    ...(turns !== undefined ? { turns } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
    ...(engine ? { engine } : {}),
    ...(raw.nativeRunId !== undefined ? { nativeRunId: string(raw.nativeRunId, 'nativeRunId') } : {}),
    ...(groups ? { groups } : {}),
  };
}
