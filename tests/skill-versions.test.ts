import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  experimentSkillVersions, parseSkillVersionPath, prepareSkillVersions, resolveSkillVersions, skillVersionPath,
} from '../src/skill-versions.js';

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]) => execFileSync('git', [
  '-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args,
], { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

async function repository() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'evals-skill-versions-')));
  directories.push(root);
  git(root, 'init', '-q', '-b', 'main');
  await mkdir(join(root, 'skills', 'greeter', 'docs'), { recursive: true });
  await writeFile(join(root, 'skills', 'greeter', 'SKILL.md'), 'v1\n');
  await writeFile(join(root, 'skills', 'greeter', 'docs', 'notes.md'), 'old notes\n');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'v1');
  git(root, 'tag', 'release/v1');
  await writeFile(join(root, 'skills', 'greeter', 'SKILL.md'), 'v2\n');
  git(root, 'rm', '-q', 'skills/greeter/docs/notes.md');
  git(root, 'commit', '-qam', 'v2');
  const version = skillVersionPath({ skill: 'skills/greeter', ref: 'release/v1' });
  await writeFile(join(root, 'skills.experiment.yaml'), [
    'name: skills', 'evals: [greeter.eval.yaml]', 'baseline: current', 'variants:',
    '  current:', '    overrides: { skills: [skills/greeter] }',
    '  previous:', `    overrides: { skills: ["${version}"] }`, '',
  ].join('\n'));
  return { root, version };
}

async function tree(directory: string, prefix = ''): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    found.push(...(entry.isDirectory() ? await tree(join(directory, entry.name), path) : [path]));
  }
  return found.sort();
}

describe('skill-version paths', () => {
  it('round-trips the exact ref through the encoded last segment', () => {
    const path = skillVersionPath({ skill: 'skills/greeter', ref: 'origin/main' });
    expect(path).toBe('.copilot/evals/skill-versions/skills/greeter/origin%2Fmain');
    expect(parseSkillVersionPath(path)).toEqual({ skill: 'skills/greeter', ref: 'origin/main' });
    expect(parseSkillVersionPath('.copilot/evals/skill-versions/skills/greeter/working-copy')).toBeUndefined();
    expect(parseSkillVersionPath('.copilot/evals/skill-versions/../x/main')).toBeUndefined();
    expect(parseSkillVersionPath('skills/greeter')).toBeUndefined();
  });
});

describe('skill-version preparation from local Git', () => {
  it('finds referenced versions and refreshes them from the ref, replacing stale content', async () => {
    const { root, version } = await repository();
    expect(await experimentSkillVersions(root, 'skills.experiment.yaml')).toEqual([{ skill: 'skills/greeter', ref: 'release/v1' }]);
    await mkdir(join(root, version), { recursive: true });
    await writeFile(join(root, version, 'stale.md'), 'stale\n');
    const prepared = await prepareSkillVersions(root, ['skills.experiment.yaml']);
    expect(prepared).toEqual([expect.objectContaining({ skill: 'skills/greeter', ref: 'release/v1', commit: git(root, 'rev-parse', 'release/v1') })]);
    expect(await tree(join(root, version))).toEqual(['SKILL.md', 'docs/notes.md']);
    expect(await readFile(join(root, version, 'SKILL.md'), 'utf8')).toBe('v1\n');
    expect(await readFile(join(root, '.copilot', 'evals', 'skill-versions', '.gitignore'), 'utf8')).toBe('*\n');
    expect(git(root, 'status', '--porcelain')).toBe('?? skills.experiment.yaml');
    await prepareSkillVersions(root, ['skills.experiment.yaml']);
    expect(await tree(join(root, version))).toEqual(['SKILL.md', 'docs/notes.md']);
  });

  it('fails closed on refs Git cannot resolve locally and on skills without SKILL.md', async () => {
    const { root } = await repository();
    await writeFile(join(root, 'missing.experiment.yaml'),
      `variants: { a: { overrides: { skills: ["${skillVersionPath({ skill: 'skills/greeter', ref: 'origin/nope' })}"] } } }\n`);
    await expect(prepareSkillVersions(root, ['missing.experiment.yaml'])).rejects.toMatchObject({ code: 'skill-version-ref-unresolved' });
    await writeFile(join(root, 'empty.experiment.yaml'),
      `variants: { a: { overrides: { skills: ["${skillVersionPath({ skill: 'skills/absent', ref: 'main' })}"] } } }\n`);
    await expect(prepareSkillVersions(root, ['empty.experiment.yaml'])).rejects.toMatchObject({ code: 'skill-version-skill-md-missing' });
    await expect(prepareSkillVersions(root, ['absent.experiment.yaml'])).rejects.toMatchObject({ code: 'experiment-file-invalid' });
  });

  it('resolves nested experiment references from the experiment folder, as Vally does', async () => {
    const { root, version } = await repository();
    await mkdir(join(root, 'evals'));
    await writeFile(join(root, 'evals', 'model.experiment.yaml'), [
      'variants:',
      `  a: { environment: { skills: ["../${version}"] } }`,
      `  b: { environment: { skills: ["${skillVersionPath({ skill: 'skills/greeter', ref: 'main' })}"] } }`, '',
    ].join('\n'));
    expect(await experimentSkillVersions(root, 'evals/model.experiment.yaml')).toEqual([{ skill: 'skills/greeter', ref: 'release/v1' }]);
    const prepared = await prepareSkillVersions(root, ['evals/model.experiment.yaml']);
    expect(prepared).toEqual([expect.objectContaining({ commit: git(root, 'rev-parse', 'release/v1') })]);
    expect(await readFile(join(root, version, 'SKILL.md'), 'utf8')).toBe('v1\n');
  });

  it('leaves experiments without skill versions untouched', async () => {
    const { root } = await repository();
    await writeFile(join(root, 'plain.experiment.yaml'), 'variants: { a: { overrides: { skills: [skills/greeter] } } }\n');
    expect(await prepareSkillVersions(root, ['plain.experiment.yaml'])).toEqual([]);
    expect(await readdir(root)).not.toContain('.copilot');
  });

  it('accepts semver build tags, restores the ignore rule, keeps executable bits and resolves without writing', async () => {
    const { root } = await repository();
    await writeFile(join(root, 'skills', 'greeter', 'run.sh'), '#!/bin/sh\n');
    git(root, 'add', '.');
    git(root, 'update-index', '--chmod=+x', 'skills/greeter/run.sh');
    git(root, 'commit', '-q', '-m', 'script');
    git(root, 'tag', 'v1.0.0+build@1');
    const version = skillVersionPath({ skill: 'skills/greeter', ref: 'v1.0.0+build@1' });
    await writeFile(join(root, 'tag.experiment.yaml'), `variants: { a: { overrides: { skills: ["${version}"] } } }\n`);
    const commit = git(root, 'rev-parse', 'v1.0.0+build@1');
    expect(await resolveSkillVersions(root, ['tag.experiment.yaml'])).toEqual([{ path: version, commit }]);
    expect(await readdir(root)).not.toContain('.copilot');
    await mkdir(join(root, '.copilot', 'evals', 'skill-versions'), { recursive: true });
    await writeFile(join(root, '.copilot', 'evals', 'skill-versions', '.gitignore'), '# emptied\n');
    expect(await prepareSkillVersions(root, ['tag.experiment.yaml'])).toEqual([expect.objectContaining({ path: version, commit })]);
    expect(await readFile(join(root, '.copilot', 'evals', 'skill-versions', '.gitignore'), 'utf8')).toBe('*\n');
    if (process.platform !== 'win32') expect((await stat(join(root, version, 'run.sh'))).mode & 0o111).not.toBe(0);
  });
});
