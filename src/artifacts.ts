import { crc32, inflateRawSync } from 'node:zlib';
import { ReportingError, type GitHubClient } from './github.js';
import { object } from './policy.js';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const ZIP64_MARKER = 0xffffffff;
const MAX_ZIP_COMMENT = 0xffff;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export interface ReportArtifact {
  id: number;
  digest: string;
  reportId: string;
  command: 'lint' | 'run';
}

export function reportArtifactName(reportId: string, command: string, attempt: number, suffix: string): string {
  return `evals-report.${reportId}.${command}.${attempt}.${suffix}`;
}

export function extractSingleFileFromZip(archive: Buffer, expectedName: string, maximumBytes: number): string {
  let eocd = -1;
  const earliest = Math.max(0, archive.length - 22 - MAX_ZIP_COMMENT);
  for (let offset = archive.length - 22; offset >= earliest; offset--) {
    if (archive.readUInt32LE(offset) === EOCD_SIGNATURE && offset + 22 + archive.readUInt16LE(offset + 20) === archive.length) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new Error('Invalid ZIP archive.');
  const disk = archive.readUInt16LE(eocd + 4);
  const centralDisk = archive.readUInt16LE(eocd + 6);
  const entriesOnDisk = archive.readUInt16LE(eocd + 8);
  const totalEntries = archive.readUInt16LE(eocd + 10);
  const centralSize = archive.readUInt32LE(eocd + 12);
  const centralOffset = archive.readUInt32LE(eocd + 16);
  if (disk !== 0 || centralDisk !== 0 || entriesOnDisk !== 1 || totalEntries !== 1 ||
      centralSize === ZIP64_MARKER || centralOffset === ZIP64_MARKER ||
      centralSize < 46 || centralOffset + centralSize > eocd) {
    throw new Error('ZIP archive must contain exactly one entry.');
  }

  if (archive.readUInt32LE(centralOffset) !== CENTRAL_HEADER_SIGNATURE) throw new Error('Invalid ZIP central directory.');
  const versionMadeBy = archive.readUInt16LE(centralOffset + 4);
  const flags = archive.readUInt16LE(centralOffset + 8);
  const method = archive.readUInt16LE(centralOffset + 10);
  const expectedCrc = archive.readUInt32LE(centralOffset + 16);
  const compressedSize = archive.readUInt32LE(centralOffset + 20);
  const uncompressedSize = archive.readUInt32LE(centralOffset + 24);
  const nameLength = archive.readUInt16LE(centralOffset + 28);
  const extraLength = archive.readUInt16LE(centralOffset + 30);
  const commentLength = archive.readUInt16LE(centralOffset + 32);
  const diskStart = archive.readUInt16LE(centralOffset + 34);
  const externalAttr = archive.readUInt32LE(centralOffset + 38);
  const localOffset = archive.readUInt32LE(centralOffset + 42);
  if (46 + nameLength + extraLength + commentLength !== centralSize || diskStart !== 0 ||
      (flags & 0x0041) !== 0 || (method !== 0 && method !== 8) ||
      compressedSize === ZIP64_MARKER || uncompressedSize === ZIP64_MARKER || localOffset === ZIP64_MARKER ||
      uncompressedSize > maximumBytes || (externalAttr & 0x10) !== 0) {
    throw new Error('Unsupported or unsafe ZIP entry.');
  }
  if ((versionMadeBy >> 8) === 3) {
    const unixType = (externalAttr >>> 16) & 0o170000;
    if (unixType !== 0 && unixType !== 0o100000) throw new Error('ZIP entry must be a regular file.');
  }
  const centralName = archive.subarray(centralOffset + 46, centralOffset + 46 + nameLength).toString('utf8');
  if (centralName !== expectedName) throw new Error('Unexpected ZIP entry name.');

  if (localOffset + 30 > centralOffset || archive.readUInt32LE(localOffset) !== LOCAL_HEADER_SIGNATURE) {
    throw new Error('Invalid ZIP local header.');
  }
  const localFlags = archive.readUInt16LE(localOffset + 6);
  const localMethod = archive.readUInt16LE(localOffset + 8);
  const localNameLength = archive.readUInt16LE(localOffset + 26);
  const localExtraLength = archive.readUInt16LE(localOffset + 28);
  const dataStart = localOffset + 30 + localNameLength + localExtraLength;
  const dataEnd = dataStart + compressedSize;
  if ((localFlags & 0x0041) !== 0 || localMethod !== method || dataEnd > centralOffset) {
    throw new Error('Invalid ZIP local entry.');
  }
  const localName = archive.subarray(localOffset + 30, localOffset + 30 + localNameLength).toString('utf8');
  if (localName !== expectedName) throw new Error('Mismatched ZIP entry name.');
  if ((localFlags & 0x0008) === 0 && (
    archive.readUInt32LE(localOffset + 14) !== expectedCrc ||
    archive.readUInt32LE(localOffset + 18) !== compressedSize ||
    archive.readUInt32LE(localOffset + 22) !== uncompressedSize
  )) {
    throw new Error('Mismatched ZIP local metadata.');
  }

  const compressed = archive.subarray(dataStart, dataEnd);
  let content: Buffer;
  if (method === 0) {
    if (compressedSize !== uncompressedSize) throw new Error('Invalid stored ZIP entry.');
    content = compressed;
  } else {
    content = inflateRawSync(compressed, { maxOutputLength: maximumBytes });
  }
  if (content.length !== uncompressedSize || content.length > maximumBytes || crc32(content) !== expectedCrc) {
    throw new Error('Corrupt ZIP entry.');
  }
  return UTF8_DECODER.decode(content);
}

export async function discoverReportArtifacts(
  client: GitHubClient,
  context: { repository: string; runId: number; attempt: number; reportId: string },
  includeLint = true,
): Promise<{ run?: ReportArtifact; lint?: ReportArtifact }> {
  const found: { run?: ReportArtifact; lint?: ReportArtifact } = {};
  const prefix = context.reportId.replace(/-(?:lint|run)$/, '');
  for (let page = 1; ; page++) {
    if (page > 100) throw new ReportingError('artifact-pagination-limit');
    const response = object(await client.request(
      'GET', `/repos/${context.repository}/actions/runs/${context.runId}/artifacts?per_page=100&page=${page}`,
    ));
    if (!Array.isArray(response.artifacts)) throw new ReportingError('invalid-artifact-list');
    for (const value of response.artifacts) {
      const artifact = object(value);
      if (typeof artifact.name !== 'string') throw new ReportingError('invalid-artifact-list');
      const match = /^evals-report\.([A-Za-z0-9][A-Za-z0-9_-]{0,63})\.(lint|run)\.([1-9]\d*)\.[A-Za-z0-9]{6}$/.exec(artifact.name);
      if (!match || Number(match[3]) !== context.attempt) continue;
      const reportId = match[1]!;
      const command = match[2] as 'lint' | 'run';
      if ((!includeLint && command === 'lint') ||
          (reportId !== context.reportId && reportId !== `${prefix}-${command}`)) continue;
      if (found[command]) throw new ReportingError('ambiguous-report-artifacts');
      if (artifact.expired !== false) throw new ReportingError('report-artifact-expired');
      if (typeof artifact.id !== 'number' || !Number.isSafeInteger(artifact.id) || artifact.id < 1 ||
          object(artifact.workflow_run).id !== context.runId) {
        throw new ReportingError('invalid-artifact-identity');
      }
      if (typeof artifact.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(artifact.digest)) {
        throw new ReportingError('artifact-digest-unavailable');
      }
      found[command] = { id: artifact.id, digest: artifact.digest.slice(7), reportId, command };
    }
    if (response.artifacts.length < 100) return found;
  }
}

export interface ShardArtifact {
  id: number;
  digest: string;
  attempt: number;
  index: number;
  total: number;
}

export function shardArtifactName(reportId: string, attempt: number, index: number, total: number, suffix: string): string {
  return `evals-experiment-shard.${reportId}.${attempt}.${index}-of-${total}.${suffix}`;
}

/**
 * Finds one shard artifact per index for this report. A rerun of failed jobs keeps successful shards
 * from earlier attempts, so each index uses its latest attempt not after the current one.
 */
export async function discoverShardArtifacts(
  client: GitHubClient,
  context: { repository: string; runId: number; attempt: number; reportId: string },
): Promise<ShardArtifact[]> {
  const candidates = new Map<number, { artifact: Record<string, unknown>; attempt: number; total: number; duplicate: boolean }>();
  for (let page = 1; ; page++) {
    if (page > 100) throw new ReportingError('artifact-pagination-limit');
    const response = object(await client.request(
      'GET', `/repos/${context.repository}/actions/runs/${context.runId}/artifacts?per_page=100&page=${page}`,
    ));
    if (!Array.isArray(response.artifacts)) throw new ReportingError('invalid-artifact-list');
    for (const value of response.artifacts) {
      const artifact = object(value);
      if (typeof artifact.name !== 'string') throw new ReportingError('invalid-artifact-list');
      const match = /^evals-experiment-shard\.([A-Za-z0-9][A-Za-z0-9_-]{0,63})\.([1-9]\d*)\.([1-9]\d{0,2})-of-([1-9]\d{0,2})\.[A-Za-z0-9]{6}$/
        .exec(artifact.name);
      if (!match || match[1] !== context.reportId) continue;
      const attempt = Number(match[2]);
      const index = Number(match[3]);
      const total = Number(match[4]);
      if (attempt > context.attempt || index > total) continue;
      const current = candidates.get(index);
      if (!current || attempt > current.attempt) candidates.set(index, { artifact, attempt, total, duplicate: false });
      else if (attempt === current.attempt) current.duplicate = true;
    }
    if (response.artifacts.length < 100) break;
  }
  if (!candidates.size) throw new ReportingError('experiment-shards-not-found');
  const totals = new Set([...candidates.values()].map((candidate) => candidate.total));
  const total = [...totals][0]!;
  if (totals.size !== 1 || candidates.size !== total) throw new ReportingError('experiment-shards-incomplete');
  const shards: ShardArtifact[] = [];
  for (let index = 1; index <= total; index++) {
    const candidate = candidates.get(index);
    if (!candidate) throw new ReportingError('experiment-shards-incomplete');
    if (candidate.duplicate) throw new ReportingError('ambiguous-shard-artifacts');
    const { artifact } = candidate;
    if (artifact.expired !== false) throw new ReportingError('report-artifact-expired');
    if (typeof artifact.id !== 'number' || !Number.isSafeInteger(artifact.id) || artifact.id < 1 ||
        object(artifact.workflow_run).id !== context.runId) {
      throw new ReportingError('invalid-artifact-identity');
    }
    if (typeof artifact.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(artifact.digest)) {
      throw new ReportingError('artifact-digest-unavailable');
    }
    shards.push({ id: artifact.id, digest: artifact.digest.slice(7), attempt: candidate.attempt, index, total });
  }
  return shards;
}
