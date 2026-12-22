import { extractTarGz } from './tar';

const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_CODELOAD_BASE = 'https://codeload.github.com';
const USER_AGENT = 'Cartograph-Repo-Analyzer/1.0';
const MAX_COMPRESSED_ARCHIVE_BYTES = 100 * 1024 * 1024; // 100 MB
const API_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;

export interface ParsedGitHubRepo {
  owner: string;
  repo: string;
  /** Canonical lowercase GitHub repository URL: https://github.com/owner/repo */
  canonicalUrl: string;
  /** Display name: owner/repo */
  fullName: string;
}

export interface FetchedRepository {
  owner: string;
  repo: string;
  canonicalUrl: string;
  fullName: string;
  branch: string;
  commitHash: string;
  filesExtracted: number;
  totalBytes: number;
}

const VALID_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;

/**
 * Parses and normalizes a public GitHub repository URL.
 * Rejects non-GitHub URLs, private/SSH git syntax, or malformed paths.
 */
export function parseGitHubRepoUrl(rawUrl: string): ParsedGitHubRepo {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('Please provide a GitHub repository URL.');
  }

  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`Invalid repository URL: "${rawUrl}"`);
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}". Use an https:// GitHub URL.`);
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') {
    throw new Error(`Only public github.com repositories are supported (received host "${parsed.hostname}").`);
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length < 2) {
    throw new Error(`URL must include both owner and repository name: "${rawUrl}"`);
  }

  const owner = segments[0];
  const rawRepo = segments[1].replace(/\.git$/i, '');

  if (
    !VALID_SEGMENT_RE.test(owner) ||
    !VALID_SEGMENT_RE.test(rawRepo) ||
    owner === '.' ||
    owner === '..' ||
    rawRepo === '.' ||
    rawRepo === '..'
  ) {
    throw new Error(`Invalid GitHub owner or repository name in "${rawUrl}".`);
  }

  const canonicalOwner = owner.toLowerCase();
  const canonicalRepo = rawRepo.toLowerCase();

  return {
    owner,
    repo: rawRepo,
    canonicalUrl: `https://github.com/${canonicalOwner}/${canonicalRepo}`,
    fullName: `${owner}/${rawRepo}`,
  };
}

interface GitHubRepoMetadata {
  full_name?: string;
  default_branch?: string;
  private?: boolean;
  empty?: boolean;
}

function formatGitHubError(status: number, statusText: string, fullName: string, headers: Headers): string {
  if (status === 404) {
    return `Repository "${fullName}" was not found on GitHub (or it is private). Only public repositories are supported.`;
  }
  if ((status === 403 || status === 429) && headers.get('x-ratelimit-remaining') === '0') {
    return `GitHub API rate limit exceeded while fetching "${fullName}". Please wait and try again.`;
  }
  if (status === 403 || status === 401) {
    return `Access denied by GitHub (${status}) for "${fullName}". Only public repositories are supported.`;
  }
  return `GitHub returned ${status} ${statusText} for "${fullName}".`;
}

async function readResponseWithLimit(response: Response, maxBytes: number): Promise<Buffer> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const expected = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(expected) && expected > maxBytes) {
      const limitMb = Math.round(maxBytes / (1024 * 1024));
      throw new Error(`Repository archive exceeds the ${limitMb} MB download limit.`);
    }
  }

  if (!response.body) {
    const arr = await response.arrayBuffer();
    if (arr.byteLength > maxBytes) {
      const limitMb = Math.round(maxBytes / (1024 * 1024));
      throw new Error(`Repository archive exceeds the ${limitMb} MB download limit.`);
    }
    return Buffer.from(arr);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        const limitMb = Math.round(maxBytes / (1024 * 1024));
        throw new Error(`Repository archive exceeds the ${limitMb} MB download limit.`);
      }
      chunks.push(value);
    }
  }

  return Buffer.concat(chunks, totalBytes);
}

/**
 * Fetches a public GitHub repository's metadata, resolves the default branch HEAD commit SHA,
 * downloads its tarball archive, and extracts it into destDir.
 *
 * Uses unauthenticated public GitHub endpoints only; no tokens or scopes are ever stored.
 */
export async function fetchGitHubRepositoryArchive(
  parsed: ParsedGitHubRepo,
  destDir: string
): Promise<FetchedRepository> {
  const repoEndpoint = `${GITHUB_API_BASE}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`;

  const metaRes = await fetch(repoEndpoint, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/vnd.github+json',
    },
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });

  if (!metaRes.ok) {
    throw new Error(
      formatGitHubError(metaRes.status, metaRes.statusText, parsed.fullName, metaRes.headers)
    );
  }

  const meta = (await metaRes.json()) as GitHubRepoMetadata;
  if (meta.private) {
    throw new Error(`Repository "${parsed.fullName}" is private. Only public repositories are supported.`);
  }

  const branch = meta.default_branch?.trim();
  if (!branch) {
    throw new Error(`Repository "${parsed.fullName}" has no default branch.`);
  }

  const canonicalFullName = meta.full_name?.trim() || parsed.fullName;

  // Resolve exact HEAD commit SHA on the default branch so the archive commit is recorded accurately
  const commitEndpoint = `${repoEndpoint}/commits/${encodeURIComponent(branch)}`;
  const commitRes = await fetch(commitEndpoint, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/vnd.github.sha',
    },
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });

  if (!commitRes.ok) {
    if (commitRes.status === 409 || commitRes.status === 404) {
      throw new Error(
        `Repository "${canonicalFullName}" has no commits on branch "${branch}".`
      );
    }
    throw new Error(
      formatGitHubError(commitRes.status, commitRes.statusText, canonicalFullName, commitRes.headers)
    );
  }

  const commitHash = (await commitRes.text()).trim();
  if (!/^[0-9a-f]{7,40}$/i.test(commitHash)) {
    throw new Error(`Could not resolve a valid commit hash for "${canonicalFullName}" (${branch}).`);
  }

  // Download archive for the exact commit hash (no API rate-limit consumption on codeload)
  const archiveUrl = `${GITHUB_CODELOAD_BASE}/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/tar.gz/${encodeURIComponent(commitHash)}`;
  const archiveRes = await fetch(archiveUrl, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/gzip',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });

  if (!archiveRes.ok) {
    throw new Error(
      `Failed to download repository archive for "${canonicalFullName}" at ${commitHash.slice(0, 7)} (HTTP ${archiveRes.status}).`
    );
  }

  const archiveBuffer = await readResponseWithLimit(archiveRes, MAX_COMPRESSED_ARCHIVE_BYTES);
  const { filesExtracted, totalBytes } = extractTarGz(archiveBuffer, destDir, {
    stripComponents: 1,
  });

  if (filesExtracted === 0) {
    throw new Error(`Repository archive for "${canonicalFullName}" extracted zero files.`);
  }

  const [canonicalOwner, canonicalRepo] = canonicalFullName.split('/');

  return {
    owner: canonicalOwner ?? parsed.owner,
    repo: canonicalRepo ?? parsed.repo,
    canonicalUrl: `https://github.com/${canonicalFullName.toLowerCase()}`,
    fullName: canonicalFullName,
    branch,
    commitHash,
    filesExtracted,
    totalBytes,
  };
}
