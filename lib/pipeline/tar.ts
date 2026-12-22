import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';

export interface ExtractTarGzOptions {
  /** Number of leading path segments to strip (GitHub tarballs have 1 top-level directory). */
  stripComponents?: number;
  /** Maximum number of regular files allowed before aborting. */
  maxFiles?: number;
  /** Maximum total uncompressed file bytes allowed before aborting. */
  maxTotalBytes?: number;
}

export interface ExtractTarGzResult {
  filesExtracted: number;
  totalBytes: number;
}

const DEFAULT_MAX_FILES = 20_000;
const DEFAULT_MAX_TOTAL_BYTES = 200 * 1024 * 1024; // 200 MB

function isZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i++) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function readNullTerminatedAscii(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length);
  const zeroIdx = slice.indexOf(0);
  const end = zeroIdx === -1 ? slice.length : zeroIdx;
  return slice.subarray(0, end).toString('utf8');
}

function parseOctal(buf: Buffer, start: number, length: number): number {
  const raw = readNullTerminatedAscii(buf, start, length).trim();
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 8);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Parses PAX extended header records of the form "<byte-length> <key>=<value>\n".
 */
function parsePaxRecords(data: Buffer): Record<string, string> {
  const records: Record<string, string> = {};
  let offset = 0;

  while (offset < data.length) {
    const spaceIdx = data.indexOf(0x20, offset); // ' '
    if (spaceIdx === -1) break;

    const lenStr = data.subarray(offset, spaceIdx).toString('ascii');
    const recordLen = Number.parseInt(lenStr, 10);
    if (!Number.isFinite(recordLen) || recordLen <= 0 || offset + recordLen > data.length) {
      break;
    }

    // Record ends with '\n'; payload sits between spaceIdx+1 and offset+recordLen-1
    const lineEnd = data[offset + recordLen - 1] === 0x0a ? offset + recordLen - 1 : offset + recordLen;
    const kv = data.subarray(spaceIdx + 1, lineEnd).toString('utf8');
    const eqIdx = kv.indexOf('=');
    if (eqIdx !== -1) {
      records[kv.slice(0, eqIdx)] = kv.slice(eqIdx + 1);
    }

    offset += recordLen;
  }

  return records;
}

/**
 * Safely resolves an archive entry path inside destDir, returning null if it should be skipped.
 * Throws if path traversal is detected.
 */
function resolveSafeOutputPath(
  resolvedDest: string,
  entryPath: string,
  stripComponents: number
): string | null {
  if (entryPath.includes('\0')) {
    throw new Error('Archive entry contains null byte in path.');
  }

  const normalizedSlashes = entryPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = normalizedSlashes.split('/').filter((seg) => seg.length > 0 && seg !== '.');

  if (segments.some((seg) => seg === '..')) {
    throw new Error(`Archive entry contains unsafe path traversal: "${entryPath}"`);
  }

  const stripped = segments.slice(stripComponents);
  if (stripped.length === 0) {
    return null;
  }

  const targetPath = path.resolve(resolvedDest, ...stripped);
  const destPrefix = resolvedDest.endsWith(path.sep)
    ? resolvedDest
    : resolvedDest + path.sep;

  if (!targetPath.startsWith(destPrefix)) {
    throw new Error(`Archive entry escapes target directory: "${entryPath}"`);
  }

  return targetPath;
}

/**
 * Decompresses and extracts a .tar.gz buffer into destDir using Node built-ins.
 * Supports USTAR, PAX extended headers ('x'/'g'), and GNU longname ('L') entries.
 */
export function extractTarGz(
  gzipBuffer: Buffer,
  destDir: string,
  options?: ExtractTarGzOptions
): ExtractTarGzResult {
  const stripComponents = options?.stripComponents ?? 1;
  const maxFiles = options?.maxFiles ?? DEFAULT_MAX_FILES;
  const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;

  const resolvedDest = path.resolve(destDir);
  fs.mkdirSync(resolvedDest, { recursive: true });

  let tarBuffer: Buffer;
  try {
    tarBuffer = zlib.gunzipSync(gzipBuffer, { maxOutputLength: maxTotalBytes + 32 * 1024 * 1024 });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to decompress repository archive: ${detail}`);
  }

  let offset = 0;
  let filesExtracted = 0;
  let totalBytes = 0;

  let globalPax: Record<string, string> = {};
  let nextPax: Record<string, string> = {};
  let nextGnuLongName: string | null = null;
  const createdDirs = new Set<string>();

  while (offset + 512 <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + 512);
    offset += 512;

    if (isZeroBlock(header)) {
      // End of archive (or first of two zero blocks)
      if (offset + 512 <= tarBuffer.length && isZeroBlock(tarBuffer.subarray(offset, offset + 512))) {
        break;
      }
      continue;
    }

    const typeflag = String.fromCharCode(header[156]);
    const rawName = readNullTerminatedAscii(header, 0, 100);
    const ustarMagic = readNullTerminatedAscii(header, 257, 6);
    const prefix = ustarMagic.startsWith('ustar')
      ? readNullTerminatedAscii(header, 345, 155)
      : '';

    let size = parseOctal(header, 124, 12);
    if (nextPax.size !== undefined) {
      const paxSize = Number.parseInt(nextPax.size, 10);
      if (Number.isFinite(paxSize) && paxSize >= 0) {
        size = paxSize;
      }
    }

    const dataStart = offset;
    const dataEnd = dataStart + size;
    if (dataEnd > tarBuffer.length) {
      throw new Error('Repository archive is truncated or malformed.');
    }

    const paddedSize = Math.ceil(size / 512) * 512;
    offset += paddedSize;

    // Handle metadata headers that describe the next entry
    if (typeflag === 'x') {
      nextPax = { ...nextPax, ...parsePaxRecords(tarBuffer.subarray(dataStart, dataEnd)) };
      continue;
    }
    if (typeflag === 'g') {
      globalPax = { ...globalPax, ...parsePaxRecords(tarBuffer.subarray(dataStart, dataEnd)) };
      continue;
    }
    if (typeflag === 'L') {
      nextGnuLongName = readNullTerminatedAscii(tarBuffer, dataStart, size);
      continue;
    }
    if (typeflag === 'K') {
      // GNU long linkname — ignore along with symlinks
      continue;
    }

    const entryPath =
      nextPax.path ??
      globalPax.path ??
      nextGnuLongName ??
      (prefix ? `${prefix}/${rawName}` : rawName);

    nextPax = {};
    nextGnuLongName = null;

    // Regular file ('0' or '\0'); skip directories ('5'), symlinks ('1'/'2'), etc.
    if (typeflag !== '0' && typeflag !== '\0') {
      continue;
    }

    const outPath = resolveSafeOutputPath(resolvedDest, entryPath, stripComponents);
    if (!outPath) {
      continue;
    }

    filesExtracted += 1;
    if (filesExtracted > maxFiles) {
      throw new Error(
        `Repository exceeds the ${maxFiles.toLocaleString()} file extraction limit.`
      );
    }

    totalBytes += size;
    if (totalBytes > maxTotalBytes) {
      const limitMb = Math.round(maxTotalBytes / (1024 * 1024));
      throw new Error(`Repository archive exceeds the ${limitMb} MB extracted size limit.`);
    }

    const parentDir = path.dirname(outPath);
    if (!createdDirs.has(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
      createdDirs.add(parentDir);
    }

    fs.writeFileSync(outPath, tarBuffer.subarray(dataStart, dataEnd));
  }

  return { filesExtracted, totalBytes };
}
