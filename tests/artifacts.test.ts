import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import { crc32, deflateRawSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { discoverReportArtifacts, discoverShardArtifacts, extractSingleFileFromZip, reportArtifactName, shardArtifactName } from '../src/artifacts.js';
import { type GitHubClient, ReportingError } from '../src/github.js';

const context = { repository: 'o/r', runId: 100, attempt: 2, reportId: 'evals' };
const artifact = (command = 'run', overrides: Record<string, unknown> = {}) => ({
  id: command === 'run' ? 123 : 124, name: reportArtifactName('evals', command, 2, 'ABC123'),
  digest: `sha256:${'d'.repeat(64)}`, expired: false, workflow_run: { id: 100 }, ...overrides,
});
function fixture(artifacts: unknown[]) {
  const request = vi.fn<GitHubClient['request']>(async (_method, path) => {
    const page = Number(new URL(`https://example.test${path}`).searchParams.get('page'));
    return { artifacts: artifacts.slice((page - 1) * 100, page * 100) };
  });
  return { request };
}

it('discovers only structured reports for the selected identity and attempt in the current run', async () => {
  const client = fixture([
    artifact('run'), artifact('lint'),
    artifact('run', { name: reportArtifactName('other', 'run', 2, 'ABC123') }),
    artifact('run', { name: reportArtifactName('evals', 'run', 1, 'ABC123') }),
    { name: 'evals-transcripts-evals-ABC123' }, { name: 'unrelated' },
  ]);
  expect(await discoverReportArtifacts(client, context)).toEqual({
    run: { id: 123, digest: 'd'.repeat(64), reportId: 'evals', command: 'run' },
    lint: { id: 124, digest: 'd'.repeat(64), reportId: 'evals', command: 'lint' },
  });
  expect(client.request).toHaveBeenCalledExactlyOnceWith(
    'GET', '/repos/o/r/actions/runs/100/artifacts?per_page=100&page=1',
  );
});

it('recognizes suffixed identities and all-mode companion lint reports', async () => {
  const client = fixture([
    artifact('run', { name: reportArtifactName('evals-run', 'run', 2, 'ABC123') }),
    artifact('lint', { name: reportArtifactName('evals-lint', 'lint', 2, 'ABC123') }),
  ]);
  expect(await discoverReportArtifacts(client, context)).toMatchObject({
    run: { reportId: 'evals-run' }, lint: { reportId: 'evals-lint' },
  });
});

it('paginates before selecting evidence and rejects duplicates even on later pages', async () => {
  const artifacts = [artifact(), ...Array.from({ length: 99 }, () => ({ name: 'unrelated' })), artifact('lint')];
  const client = fixture(artifacts);
  expect(await discoverReportArtifacts(client, context)).toHaveProperty('lint.id', 124);
  expect(client.request).toHaveBeenCalledTimes(2);
  await expect(discoverReportArtifacts(fixture([...artifacts, artifact('run', { id: 125 })]), context))
    .rejects.toThrow('ambiguous-report-artifacts');
});

it('does not guess between suffixed and shared identities or inspect overridden lint artifacts', async () => {
  const client = fixture([
    artifact('run'),
    artifact('lint', { expired: true }),
    artifact('lint', { name: reportArtifactName('evals-lint', 'lint', 2, 'ABC123') }),
  ]);
  expect(await discoverReportArtifacts(client, context, false)).toEqual({
    run: { id: 123, digest: 'd'.repeat(64), reportId: 'evals', command: 'run' },
  });
  await expect(discoverReportArtifacts(fixture([
    artifact('run'), artifact('run', { name: reportArtifactName('evals-run', 'run', 2, 'ABC123') }),
  ]), context)).rejects.toThrow('ambiguous-report-artifacts');
});

it.each([
  [{ expired: true }, 'report-artifact-expired'],
  [{ expired: undefined }, 'report-artifact-expired'],
  [{ id: 0 }, 'invalid-artifact-identity'],
  [{ id: '123' }, 'invalid-artifact-identity'],
  [{ workflow_run: { id: 101 } }, 'invalid-artifact-identity'],
  [{ digest: undefined }, 'artifact-digest-unavailable'],
  [{ digest: 'md5:abcd' }, 'artifact-digest-unavailable'],
])('rejects unusable matching metadata %j', async (overrides, code) => {
  await expect(discoverReportArtifacts(fixture([artifact('run', overrides)]), context)).rejects.toThrow(code);
});

it('returns no matches without choosing unrelated or previous-attempt evidence', async () => {
  expect(await discoverReportArtifacts(fixture([
    artifact('run', { name: reportArtifactName('evals', 'run', 1, 'ABC123') }),
  ]), context)).toEqual({});
});

it('fails malformed listings, permission errors and unbounded pagination explicitly', async () => {
  const request = vi.fn<GitHubClient['request']>();
  for (const value of [{}, { artifacts: [null] }, { artifacts: [{}] }]) {
    request.mockResolvedValue(value);
    await expect(discoverReportArtifacts({ request }, context)).rejects.toThrow();
  }
  request.mockRejectedValue(new ReportingError('github-http-403'));
  await expect(discoverReportArtifacts({ request }, context)).rejects.toThrow('github-http-403');
  request.mockResolvedValue({ artifacts: Array.from({ length: 100 }, () => ({ name: 'unrelated' })) });
  await expect(discoverReportArtifacts({ request }, context)).rejects.toThrow('artifact-pagination-limit');
});

describe('experiment shard discovery', () => {
  const shard = (id: number, attempt: number, index: number, total: number, overrides: Record<string, unknown> = {}) => ({
    id, name: shardArtifactName('experiments', attempt, index, total, 'ABC123'),
    digest: `sha256:${String(id % 10).repeat(64)}`, expired: false, workflow_run: { id: 100 }, ...overrides,
  });
  const shardContext = { ...context, reportId: 'experiments' };
  it('takes each index from its latest attempt up to the current one', async () => {
    const client = fixture([
      shard(11, 1, 1, 2), shard(12, 1, 2, 2), shard(22, 2, 2, 2), shard(33, 3, 1, 2),
      shard(44, 2, 1, 2, { name: shardArtifactName('other', 2, 1, 2, 'ABC123') }), artifact('run'),
    ]);
    expect(await discoverShardArtifacts(client, shardContext)).toEqual([
      { id: 11, digest: '1'.repeat(64), attempt: 1, index: 1, total: 2 },
      { id: 22, digest: '2'.repeat(64), attempt: 2, index: 2, total: 2 },
    ]);
  });
  it.each([
    [[], 'experiment-shards-not-found'],
    [[shard(11, 2, 1, 2)], 'experiment-shards-incomplete'],
    [[shard(11, 2, 1, 2), shard(12, 2, 2, 3)], 'experiment-shards-incomplete'],
    [[shard(11, 2, 1, 1), shard(12, 2, 1, 1, { name: shardArtifactName('experiments', 2, 1, 1, 'XYZ789') })], 'ambiguous-shard-artifacts'],
    [[shard(11, 2, 1, 1, { expired: true })], 'report-artifact-expired'],
    [[shard(11, 2, 1, 1, { digest: null })], 'artifact-digest-unavailable'],
    [[shard(11, 2, 1, 1, { workflow_run: { id: 99 } })], 'invalid-artifact-identity'],
  ])('refuses incomplete or ambiguous shard evidence %#', async (artifacts, code) => {
    await expect(discoverShardArtifacts(fixture(artifacts), shardContext)).rejects.toMatchObject({ code });
  });
});

interface SyntheticEntry {
  name: string;
  localName?: string;
  data: Buffer;
  method?: number;
  flags?: number;
  localFlags?: number;
  versionMadeBy?: number;
  externalAttr?: number;
  crc?: number;
  uncompressedSize?: number;
  localCrc?: number;
  dataDescriptor?: boolean;
}

function buildZip(entries: SyntheticEntry[], comment = ''): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const method = entry.method ?? 8;
    const compressed = method === 8 ? deflateRawSync(entry.data) : entry.data;
    const realCrc = entry.crc ?? crc32(entry.data);
    const uncompressedSize = entry.uncompressedSize ?? entry.data.length;
    const flags = (entry.flags ?? 0) | (entry.dataDescriptor ? 0x0008 : 0);
    const localFlags = (entry.localFlags ?? flags);
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const localNameBytes = Buffer.from(entry.localName ?? entry.name, 'utf8');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(localFlags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(entry.dataDescriptor ? 0 : (entry.localCrc ?? realCrc), 14);
    local.writeUInt32LE(entry.dataDescriptor ? 0 : compressed.length, 18);
    local.writeUInt32LE(entry.dataDescriptor ? 0 : uncompressedSize, 22);
    local.writeUInt16LE(localNameBytes.length, 26);
    const descriptor = entry.dataDescriptor ? Buffer.alloc(16) : Buffer.alloc(0);
    if (entry.dataDescriptor) {
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(realCrc, 4);
      descriptor.writeUInt32LE(compressed.length, 8);
      descriptor.writeUInt32LE(uncompressedSize, 12);
    }
    locals.push(local, localNameBytes, compressed, descriptor);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(entry.versionMadeBy ?? 0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(realCrc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(entry.externalAttr ?? ((0o100644 << 16) >>> 0), 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);

    offset += local.length + localNameBytes.length + compressed.length + descriptor.length;
  }
  const centralDir = Buffer.concat(centrals);
  const commentBytes = Buffer.from(comment, 'utf8');
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(commentBytes.length, 20);
  return Buffer.concat([...locals, centralDir, eocd, commentBytes]);
}

it('extracts stored, deflated, commented and archiver-streamed report.json ZIP archives', async () => {
  const payload = JSON.stringify({ schemaVersion: 2, outcome: 'passed' });
  const data = Buffer.from(payload, 'utf8');
  expect(extractSingleFileFromZip(buildZip([{ name: 'report.json', data, method: 0 }]), 'report.json', 1024)).toBe(payload);
  expect(extractSingleFileFromZip(buildZip([{ name: 'report.json', data, method: 8 }], 'zip comment'), 'report.json', 1024)).toBe(payload);
  expect(extractSingleFileFromZip(buildZip([{ name: 'report.json', data, method: 8, dataDescriptor: true }]), 'report.json', 1024)).toBe(payload);

  // Round-trip against the exact archiver package used by @actions/artifact uploadArtifact.
  const artifactRequire = createRequire(new URL(import.meta.resolve('@actions/artifact')));
  const archiver = artifactRequire('archiver') as {
    create(format: string, options: { zlib: { level: number } }): {
      append(source: Buffer, options: { name: string }): void;
      pipe(stream: PassThrough): PassThrough;
      finalize(): Promise<void>;
    };
  };
  const chunks: Buffer[] = [];
  const sink = new PassThrough();
  const done = new Promise<Buffer>((resolve, reject) => {
    sink.on('data', (chunk: Buffer) => chunks.push(chunk));
    sink.on('end', () => resolve(Buffer.concat(chunks)));
    sink.on('error', reject);
  });
  const zip = archiver.create('zip', { zlib: { level: 6 } });
  zip.pipe(sink);
  zip.append(data, { name: 'report.json' });
  await zip.finalize();
  expect(extractSingleFileFromZip(await done, 'report.json', 1024)).toBe(payload);
});

it('rejects malformed, multi-entry, oversized, unsafe and corrupt ZIP archives', () => {
  const data = Buffer.from('{"ok":true}', 'utf8');
  const bomb = Buffer.alloc(4096, 0x61);
  for (const bad of [
    Buffer.from('not-a-zip'),
    buildZip([]),
    buildZip([{ name: 'report.json', data }, { name: 'extra.txt', data }]),
    buildZip([{ name: '../report.json', data }]),
    buildZip([{ name: 'report.json', localName: 'other.json', data }]),
    buildZip([{ name: 'report.json', data, localCrc: 0 }]),
    buildZip([{ name: 'report.json', data, externalAttr: 0x10 }]),
    buildZip([{ name: 'report.json', data, versionMadeBy: 0x0314, externalAttr: (0o120777 << 16) >>> 0 }]),
    buildZip([{ name: 'report.json', data, flags: 0x0001 }]),
    buildZip([{ name: 'report.json', data, method: 99 }]),
    buildZip([{ name: 'report.json', data, crc: (crc32(data) ^ 1) >>> 0 }]),
    buildZip([{ name: 'report.json', data: bomb, method: 8 }]),
    buildZip([{ name: 'report.json', data: bomb, method: 8, uncompressedSize: 16 }]),
    buildZip([{ name: 'report.json', data: Buffer.from([0xff, 0xfe]), method: 0 }]),
  ]) {
    expect(() => extractSingleFileFromZip(bad, 'report.json', 512)).toThrow();
  }
});
