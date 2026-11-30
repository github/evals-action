import { parseDocument } from 'yaml';
import type { GitHubClient } from './github.js';
import { NativeError } from './native.js';
import { object } from './policy.js';

export interface WorkflowRunSource {
  workflow: string;
  runId: number;
  attempt: number;
  head: string;
  pullNumber?: number;
  baseRef?: string;
  base?: string;
  trustedWorkflowSha: string;
}

function requireSource(value: unknown): asserts value {
  if (!value) throw new NativeError('workflow-run-source-mismatch', 'policy');
}

function id(value: unknown): number {
  requireSource(typeof value === 'number' && Number.isSafeInteger(value) && value > 0);
  return value;
}

function sha(value: unknown): string {
  requireSource(typeof value === 'string' && /^[a-f0-9]{40}$/.test(value));
  return value;
}

function linkedPull(value: unknown) {
  requireSource(Array.isArray(value) && value.length === 1);
  const pull = object(value[0]), base = object(pull.base);
  const baseRef = base.ref;
  requireSource(typeof baseRef === 'string' && baseRef.length > 0);
  return { number: id(pull.number), head: sha(object(pull.head).sha), baseRef, baseSha: base.sha };
}

async function verifyBranchPush(client: GitHubClient, repo: string, workflow: string, head: string): Promise<void> {
  const path = workflow.split('/').map(encodeURIComponent).join('/');
  const file = object(await client.request('GET', `/repos/${repo}/contents/${path}?ref=${head}`));
  requireSource(file.encoding === 'base64' && typeof file.content === 'string' && file.content.length <= 1_500_000);
  const document = parseDocument(Buffer.from(file.content, 'base64').toString('utf8'), { uniqueKeys: true });
  requireSource(document.errors.length === 0);
  const events = object(document.toJS({ maxAliasCount: 100 })).on;
  const push = typeof events === 'object' && events !== null && !Array.isArray(events) ? object(events).push : undefined;
  const filters = typeof push === 'object' && push !== null && !Array.isArray(push) ? object(push) : {};
  const branches = filters.branches ?? filters['branches-ignore'];
  // head_branch is also a tag's short name. GitHub excludes tag pushes only with branch-only filters.
  requireSource(Array.isArray(branches) && branches.length > 0 && filters.tags === undefined && filters['tags-ignore'] === undefined);
}

async function verifyBaseLineage(client: GitHubClient, repo: string, base: string, floor: string): Promise<void> {
  // The trigger's PR base snapshot is a lower bound: later target tips are allowed, unrelated bases are not.
  if (base !== floor) {
    const comparison = object(await client.request('GET', `/repos/${repo}/compare/${floor}...${base}?per_page=1`));
    requireSource(comparison.status === 'ahead');
  }
}

function requireTestMerge(merge: Record<string, unknown>, revision: string, base: string, head: string): void {
  const committer = object(merge.committer), verification = object(merge.verification);
  // GitHub's signed test-merge metadata binds both recorded SHAs.
  requireSource(merge.sha === revision && Array.isArray(merge.parents) && merge.parents.length === 2 &&
    object(merge.parents[0]).sha === base && object(merge.parents[1]).sha === head &&
    committer.name === 'GitHub' && committer.email === 'noreply@github.com' && verification.verified === true &&
    merge.message === `Merge ${head} into ${base}`);
}

async function mergeablePull(client: GitHubClient, repo: string, number: number, head: string, baseRef: string) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const pull = object(await client.request('GET', `/repos/${repo}/pulls/${number}`));
    const prHead = object(pull.head), base = object(pull.base);
    requireSource(pull.number === number && pull.state === 'open' && prHead.sha === head &&
      base.ref === baseRef && object(prHead.repo).full_name === repo && object(base.repo).full_name === repo);
    if (pull.mergeable === true) return pull;
    if (pull.mergeable !== null) requireSource(false);
    if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new NativeError('workflow-run-mergeability-pending', 'policy');
}

export async function verifyWorkflowRun(client: GitHubClient, payload: unknown, repo: string,
  workflow: string, workflowRef: string, trustedSha: string,
  mode: 'execute' | 'report' = 'execute'): Promise<{ source: WorkflowRunSource; revision: string; snapshotBase?: string }> {
  const event = object(payload), repository = object(event.repository), trigger = object(event.workflow_run);
  const branch = repository.default_branch;
  const workflowRefPrefix = `${repo}/.github/workflows/`;
  const workflowRefSuffix = `@refs/heads/${branch}`;
  const receivingWorkflow = workflowRef.startsWith(workflowRefPrefix) && workflowRef.endsWith(workflowRefSuffix)
    ? workflowRef.slice(workflowRefPrefix.length, workflowRef.length - workflowRefSuffix.length)
    : '';
  requireSource(event.action === 'completed' && repository.full_name === repo &&
    typeof branch === 'string' && branch && receivingWorkflow.length > 0 &&
    !receivingWorkflow.includes('/') && !receivingWorkflow.includes('\\'));
  const runId = id(trigger.id), attempt = id(trigger.run_attempt), head = sha(trigger.head_sha);
  const source: WorkflowRunSource = { workflow, runId, attempt, head, trustedWorkflowSha: sha(trustedSha) };
  // Execution rejects superseded attempts; reports stay bound to their completed source attempt.
  const attemptPath = mode === 'report' ? `/attempts/${attempt}` : '';
  const run = object(await client.request('GET', `/repos/${repo}/actions/runs/${runId}${attemptPath}`));
  for (const candidate of [trigger, run]) {
    requireSource(candidate.id === runId && candidate.run_attempt === attempt && candidate.head_sha === head &&
      candidate.workflow_id === id(trigger.workflow_id) && candidate.path === workflow && candidate.event === trigger.event &&
      candidate.status === 'completed' && candidate.conclusion === 'success' &&
      object(candidate.repository).full_name === repo && object(candidate.head_repository).full_name === repo);
  }
  if (run.event === 'push') {
    requireSource(run.head_branch === branch && trigger.head_branch === branch);
    await verifyBranchPush(client, repo, workflow, head);
    return { source, revision: head };
  }
  requireSource(run.event === 'pull_request');
  const snapshot = linkedPull(trigger.pull_requests);
  requireSource(snapshot.head === head);
  if (mode === 'report') {
    return {
      source: { ...source, pullNumber: snapshot.number, baseRef: snapshot.baseRef },
      revision: 'unknown',
      snapshotBase: sha(snapshot.baseSha),
    };
  }
  const association = linkedPull(run.pull_requests);
  requireSource(snapshot.number === association.number && snapshot.baseRef === association.baseRef && association.head === head);
  const pull = await mergeablePull(client, repo, snapshot.number, head, snapshot.baseRef);
  const base = object(pull.base);
  const baseBranch = object(await client.request('GET', `/repos/${repo}/branches/${encodeURIComponent(snapshot.baseRef)}`));
  const baseSha = sha(object(baseBranch.commit).sha);
  requireSource(baseBranch.name === snapshot.baseRef);
  await verifyBaseLineage(client, repo, baseSha, sha(snapshot.baseSha));
  const revision = sha(pull.merge_commit_sha);
  const merge = object(await client.request('GET', `/repos/${repo}/git/commits/${revision}`));
  requireTestMerge(merge, revision, baseSha, head);
  requireSource(base.ref === snapshot.baseRef);
  return { source: { ...source, pullNumber: snapshot.number, baseRef: snapshot.baseRef, base: baseSha }, revision };
}

export async function verifyRecordedRevision(
  client: GitHubClient, repo: string, revision: string, source: WorkflowRunSource | undefined,
  snapshotBase?: string,
): Promise<void> {
  if (revision === 'unknown') return;
  requireSource(source !== undefined);
  const head = sha(source.head);
  if (source.pullNumber === undefined) {
    requireSource(revision === head);
    return;
  }
  const base = sha(source.base), floor = sha(snapshotBase);
  const commitSha = sha(revision);
  const merge = object(await client.request('GET', `/repos/${repo}/git/commits/${commitSha}`));
  requireTestMerge(merge, commitSha, base, head);
  await verifyBaseLineage(client, repo, base, floor);
}
