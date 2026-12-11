import { execFile, spawn } from 'node:child_process';
import { chmod, lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { parse } from 'yaml';
import { NativeError } from './native.js';
import { containedFile, inertEnvironment } from './policy.js';

// Mirrors the Evals Core convention: `.copilot/evals/skill-versions/<skill path>/<encodeURIComponent(ref)>/`
// holds a Git-ignored copy of the committed skill at that local ref, refreshed before every run.
export const skillVersionsDirectory = '.copilot/evals/skill-versions';
const workingCopyRef = 'working-copy';
const safeRef = /^(?!-)(?!.*\.\.)(?!.*@\{)[A-Za-z0-9._/~^+@-]{1,200}$/;
const excludedEntries = new Set(['.git', '.github', '.copilot', '.vscode', 'node_modules']);
const maxFiles = 256;
const maxFileBytes = 1_000_000;
const maxTotalBytes = 4_000_000;
const execute = promisify(execFile);

export interface SkillVersion { skill: string; ref: string }
export interface PreparedSkillVersion extends SkillVersion { path: string; commit: string }

function posix(value: string): string { return value.split(sep).join('/'); }

function normalizedSkill(skill: string): string | undefined {
  const parts = skill.split('/').filter(Boolean);
  return parts.length && !parts.some((part) => part === '.' || part === '..') ? parts.join('/') : undefined;
}

export function skillVersionPath(location: SkillVersion): string {
  return `${skillVersionsDirectory}/${location.skill}/${encodeURIComponent(location.ref)}`;
}

export function parseSkillVersionPath(path: string): SkillVersion | undefined {
  const normalized = posix(path).replace(/\/+$/, '');
  if (!normalized.startsWith(`${skillVersionsDirectory}/`)) return undefined;
  const parts = normalized.slice(skillVersionsDirectory.length + 1).split('/');
  if (parts.length < 2) return undefined;
  let ref: string;
  try { ref = decodeURIComponent(parts.at(-1)!); } catch { return undefined; }
  const skill = normalizedSkill(parts.slice(0, -1).join('/'));
  return skill && ref.trim() && ref !== workingCopyRef ? { skill, ref } : undefined;
}

function strings(value: unknown, found: string[] = []): string[] {
  if (typeof value === 'string') found.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, found);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) strings(item, found);
  return found;
}

/** Lists the skill versions an experiment points at, relative to the project root. */
export async function experimentSkillVersions(root: string, experiment: string): Promise<SkillVersion[]> {
  let file: string;
  let real: string;
  let parsed: unknown;
  try {
    real = await realpath(root);
    file = await containedFile(real, experiment, 1_000_000);
    parsed = parse(await readFile(file, 'utf8'));
  } catch { throw new NativeError('experiment-file-invalid'); }
  const found = new Map<string, SkillVersion>();
  for (const value of strings(parsed)) {
    if (!value.includes('skill-versions')) continue;
    const location = parseSkillVersionPath(posix(relative(real, resolve(dirname(file), value))));
    if (location) found.set(skillVersionPath(location), location);
  }
  return [...found.values()];
}

function gitEnvironment(): NodeJS.ProcessEnv {
  return { ...inertEnvironment(process.env), GIT_TERMINAL_PROMPT: '0' };
}

async function git(cwd: string, args: string[]): Promise<Buffer> {
  const { stdout } = await execute('git', ['-c', 'core.fsmonitor=false', '-C', cwd, ...args], {
    cwd: tmpdir(), env: gitEnvironment(), encoding: 'buffer', maxBuffer: 4 * 1024 * 1024, timeout: 15_000, windowsHide: true,
  });
  return stdout;
}

function readBlobs(top: string, oids: string[]): Promise<Buffer> {
  return new Promise((resolveBlobs, reject) => {
    const child = spawn('git', ['-c', 'core.fsmonitor=false', '-C', top, 'cat-file', '--batch'], {
      cwd: tmpdir(), env: gitEnvironment(), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      reject(error);
    };
    const timer = setTimeout(() => fail(new NativeError('skill-version-git-read-failed')), 15_000);
    child.on('error', () => fail(new NativeError('skill-version-git-read-failed')));
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > maxTotalBytes + oids.length * 128) fail(new NativeError('skill-version-too-large'));
      else chunks.push(chunk);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolveBlobs(Buffer.concat(chunks));
      else reject(new NativeError('skill-version-git-read-failed'));
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(`${oids.join('\n')}\n`);
  });
}

async function assertNoLinks(root: string, target: string): Promise<void> {
  const rel = relative(root, target);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new NativeError('skill-version-path-invalid', 'policy');
  let current = root;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink()) throw new NativeError('skill-version-path-invalid', 'policy');
    } catch (error) {
      if (error instanceof NativeError) throw error;
      return;
    }
  }
}

async function resolveCommit(root: string, location: SkillVersion): Promise<{ top: string; commit: string }> {
  if (!safeRef.test(location.ref)) throw new NativeError('skill-version-ref-unresolved');
  let top: string;
  try { top = resolve((await git(root, ['rev-parse', '--show-toplevel'])).toString('utf8').trim()); }
  catch { throw new NativeError('skill-version-git-unavailable'); }
  try { return { top, commit: (await git(top, ['rev-parse', '--verify', `${location.ref}^{commit}`])).toString('utf8').trim() }; }
  catch { throw new NativeError('skill-version-ref-unresolved'); }
}

/** Replaces one skill version folder with the committed skill at a local ref. Never fetches. */
export async function refreshSkillVersion(root: string, location: SkillVersion): Promise<PreparedSkillVersion> {
  const { top, commit } = await resolveCommit(root, location);
  const skillDirectory = resolve(root, ...location.skill.split('/'));
  const prefix = posix(relative(top, skillDirectory));
  if (!prefix || prefix === '..' || prefix.startsWith('../') || isAbsolute(prefix)) throw new NativeError('skill-version-path-invalid', 'policy');
  let tree: string;
  try { tree = (await git(top, ['ls-tree', '-r', '-z', commit, '--', `${prefix}/`])).toString('utf8'); }
  catch { throw new NativeError('skill-version-git-read-failed'); }
  const requests: { path: string; oid: string; executable: boolean }[] = [];
  for (const record of tree.split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t');
    const [mode = '', , oid = ''] = record.slice(0, tab).split(/\s+/);
    const path = record.slice(tab + 1).slice(prefix.length + 1);
    const segments = path.split('/').filter(Boolean);
    if (tab < 0 || !segments.length || segments.some((segment) => excludedEntries.has(segment.toLowerCase()))) continue;
    if (mode === '120000' || mode === '160000') throw new NativeError('skill-version-unsupported-entry');
    if (mode !== '100644' && mode !== '100755') continue;
    if (!/^[a-f0-9]{40,64}$/.test(oid)) throw new NativeError('skill-version-git-read-failed');
    if (requests.length >= maxFiles) throw new NativeError('skill-version-too-large');
    requests.push({ path: segments.join('/'), oid, executable: mode === '100755' });
  }
  if (!requests.some((request) => request.path === 'SKILL.md')) throw new NativeError('skill-version-skill-md-missing');
  const raw = await readBlobs(top, requests.map((request) => request.oid));
  const files: { path: string; bytes: Buffer; executable: boolean }[] = [];
  let offset = 0;
  let total = 0;
  for (const request of requests) {
    const end = raw.indexOf(0x0a, offset);
    const [oid, type, sizeText] = raw.subarray(offset, end < 0 ? offset : end).toString('utf8').split(' ');
    const size = Number(sizeText);
    if (end < 0 || oid !== request.oid || type !== 'blob' || !Number.isSafeInteger(size) || size < 0) {
      throw new NativeError('skill-version-git-read-failed');
    }
    total += size;
    if (size > maxFileBytes || total > maxTotalBytes) throw new NativeError('skill-version-too-large');
    if (raw[end + 1 + size] !== 0x0a) throw new NativeError('skill-version-git-read-failed');
    files.push({ path: request.path, bytes: Buffer.from(raw.subarray(end + 1, end + 1 + size)), executable: request.executable });
    offset = end + 2 + size;
  }
  const versionsRoot = join(root, ...skillVersionsDirectory.split('/'));
  const target = join(root, ...skillVersionPath(location).split('/'));
  await assertNoLinks(root, target);
  await mkdir(versionsRoot, { recursive: true });
  await ensureIgnored(join(versionsRoot, '.gitignore'));
  await rm(target, { recursive: true, force: true });
  for (const file of files) {
    const destination = join(target, ...file.path.split('/'));
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, file.bytes, { flag: 'wx', mode: file.executable ? 0o755 : 0o644 });
    if (file.executable) await chmod(destination, 0o755);
  }
  return { ...location, path: skillVersionPath(location), commit };
}

// Restores the generated ignore rule so refreshed copies can never be committed by accident.
async function ensureIgnored(file: string): Promise<void> {
  let existing: string | undefined;
  try {
    if (!(await lstat(file)).isFile()) throw new NativeError('skill-version-path-invalid', 'policy');
    existing = await readFile(file, 'utf8');
  } catch (error) {
    if (error instanceof NativeError || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (existing?.split(/\r?\n/).some((line) => line.trim() === '*')) return;
  await writeFile(file, '*\n');
}

/** Resolves each referenced skill version to its commit without writing files. */
export async function resolveSkillVersions(root: string, experiments: readonly string[]): Promise<{ path: string; commit: string }[]> {
  const found = new Map<string, SkillVersion>();
  for (const experiment of experiments) {
    for (const location of await experimentSkillVersions(root, experiment)) found.set(skillVersionPath(location), location);
  }
  const resolved: { path: string; commit: string }[] = [];
  for (const [path, location] of found) resolved.push({ path, commit: (await resolveCommit(root, location)).commit });
  return resolved;
}

/** Refreshes every skill version the experiments reference before Vally runs them. */
export async function prepareSkillVersions(root: string, experiments: readonly string[]): Promise<PreparedSkillVersion[]> {
  const found = new Map<string, SkillVersion>();
  for (const experiment of experiments) {
    for (const location of await experimentSkillVersions(root, experiment)) found.set(skillVersionPath(location), location);
  }
  const prepared: PreparedSkillVersion[] = [];
  for (const location of found.values()) prepared.push(await refreshSkillVersion(root, location));
  return prepared;
}
