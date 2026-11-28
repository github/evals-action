import type { GitHubClient } from './github.js';
import { NativeError } from './native.js';
import { object } from './policy.js';

export interface WorkflowRunSource {
  workflow: string;
  runId: number;
  attempt: number;
  head: string;
  pullNumber?: number;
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
  const pull = object(value[0]);
  return { number: id(pull.number), head: sha(object(pull.head).sha), base: sha(object(pull.base).sha) };
}

export async function verifyWorkflowRun(client: GitHubClient, payload: unknown, repo: string,
  workflow: string, workflowRef: string, trustedSha: string): Promise<{ source: WorkflowRunSource; revision: string }> {
  const event = object(payload), repository = object(event.repository), trigger = object(event.workflow_run);
  const branch = repository.default_branch;
  requireSource(event.action === 'completed' && repository.full_name === repo &&
    typeof branch === 'string' && branch && workflowRef.startsWith(`${repo}/.github/workflows/`) &&
    workflowRef.slice(workflowRef.indexOf('@')) === `@refs/heads/${branch}`);
  const runId = id(trigger.id), attempt = id(trigger.run_attempt), head = sha(trigger.head_sha);
  const source: WorkflowRunSource = { workflow, runId, attempt, head, trustedWorkflowSha: sha(trustedSha) };
  // Read the latest attempt, not an old successful attempt superseded by a rerun.
  const run = object(await client.request('GET', `/repos/${repo}/actions/runs/${runId}`));
  for (const candidate of [trigger, run]) {
    requireSource(candidate.id === runId && candidate.run_attempt === attempt && candidate.head_sha === head &&
      candidate.workflow_id === id(trigger.workflow_id) && candidate.path === workflow && candidate.event === trigger.event &&
      candidate.status === 'completed' && candidate.conclusion === 'success' &&
      object(candidate.repository).full_name === repo && object(candidate.head_repository).full_name === repo);
  }
  if (run.event === 'push') {
    requireSource(run.head_branch === branch && trigger.head_branch === branch);
    return { source, revision: head };
  }
  requireSource(run.event === 'pull_request');
  const snapshot = linkedPull(trigger.pull_requests), association = linkedPull(run.pull_requests);
  requireSource(snapshot.number === association.number && snapshot.base === association.base &&
    snapshot.head === head && association.head === head);
  const pull = object(await client.request('GET', `/repos/${repo}/pulls/${snapshot.number}`));
  const prHead = object(pull.head), base = object(pull.base);
  requireSource(pull.number === snapshot.number && pull.state === 'open' && prHead.sha === head &&
    base.sha === snapshot.base && object(prHead.repo).full_name === repo && object(base.repo).full_name === repo);
  const revision = sha(pull.merge_commit_sha);
  const merge = object(await client.request('GET', `/repos/${repo}/git/commits/${revision}`));
  requireSource(merge.sha === revision && Array.isArray(merge.parents) && merge.parents.length === 2 &&
    object(merge.parents[0]).sha === snapshot.base && object(merge.parents[1]).sha === head);
  return { source: { ...source, pullNumber: snapshot.number }, revision };
}
