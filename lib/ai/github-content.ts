import * as crypto from "node:crypto";
import { parseGitHubRepoUrl } from "@/lib/pipeline/github";

const GITHUB_API_BASE = "https://api.github.com";
const GITHUB_RAW_BASE = "https://raw.githubusercontent.com";
const USER_AGENT = "Cartograph-Repo-Analyzer/1.0";
const FETCH_TIMEOUT_MS = 10_000;
const MAX_SOURCE_CHARS = 18_000;

export interface FetchedFileContent {
  content: string;
  truncated: boolean;
  hash: string;
}

export class GitHubFetchError extends Error {
  constructor(
    message: string,
    public readonly status?: number
  ) {
    super(message);
    this.name = "GitHubFetchError";
  }
}

export interface StalenessResult {
  checked: boolean;
  isStale: boolean;
  repoMoved: boolean;
  fileChanged: boolean;
  analyzedCommit: string | null;
  latestCommit: string | null;
  reason?: string;
}

function encodeRepoPath(filePath: string): string {
  return filePath
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

/**
 * Fetches a single public file from GitHub at a specific commit SHA or branch ref
 * and computes its SHA-256 hash identically to the standalone parser walker.
 */
export async function fetchGitHubFileContent(
  repoUrl: string,
  ref: string,
  filePath: string
): Promise<FetchedFileContent> {
  const parsed = parseGitHubRepoUrl(repoUrl);
  const rawUrl = `${GITHUB_RAW_BASE}/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/${encodeURIComponent(ref)}/${encodeRepoPath(filePath)}`;

  const res = await fetch(rawUrl, {
    headers: { "User-Agent": USER_AGENT },
    cache: "no-store",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (!res.ok) {
    throw new GitHubFetchError(
      `Could not fetch "${filePath}" at ref "${ref.slice(0, 7)}" (HTTP ${res.status}).`,
      res.status
    );
  }

  const fullText = await res.text();
  const hash = crypto.createHash("sha256").update(fullText).digest("hex");
  const truncated = fullText.length > MAX_SOURCE_CHARS;
  const content = truncated ? fullText.slice(0, MAX_SOURCE_CHARS) : fullText;

  return { content, truncated, hash };
}

/**
 * Checks whether the analysed commit or target file/folder has moved on GitHub's default branch.
 * Fails open with checked=false if GitHub is unreachable or rate-limited so cached reads still work.
 */
export async function checkAnalysisStaleness(params: {
  repoUrl: string | null | undefined;
  branch: string | null | undefined;
  analyzedCommit: string | null | undefined;
  targetType: "file" | "folder";
  targetKey: string;
  expectedFileHash?: string;
}): Promise<StalenessResult> {
  const {
    repoUrl,
    branch,
    analyzedCommit,
    targetType,
    targetKey,
    expectedFileHash,
  } = params;

  const baseResult: StalenessResult = {
    checked: false,
    isStale: false,
    repoMoved: false,
    fileChanged: false,
    analyzedCommit: analyzedCommit ?? null,
    latestCommit: null,
  };

  if (!repoUrl || !branch || !analyzedCommit) {
    return baseResult;
  }

  try {
    const parsed = parseGitHubRepoUrl(repoUrl);
    const commitEndpoint = `${GITHUB_API_BASE}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/commits/${encodeURIComponent(branch)}`;

    const commitRes = await fetch(commitEndpoint, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "application/vnd.github.sha",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (!commitRes.ok) {
      return baseResult;
    }

    const latestCommit = (await commitRes.text()).trim();
    if (!/^[0-9a-f]{7,40}$/i.test(latestCommit)) {
      return baseResult;
    }

    const repoMoved = latestCommit.toLowerCase() !== analyzedCommit.toLowerCase();
    if (!repoMoved) {
      return {
        checked: true,
        isStale: false,
        repoMoved: false,
        fileChanged: false,
        analyzedCommit,
        latestCommit,
      };
    }

    let fileChanged = false;
    if (targetType === "file" && expectedFileHash) {
      try {
        const latestFile = await fetchGitHubFileContent(
          repoUrl,
          latestCommit,
          targetKey
        );
        fileChanged = latestFile.hash !== expectedFileHash;
      } catch (err) {
        // Only treat confirmed 404 removal/rename as a file change; transient 429/5xx/timeouts stay unknown
        fileChanged = err instanceof GitHubFetchError && err.status === 404;
      }
    } else if (targetType === "folder") {
      try {
        const compareEndpoint = `${GITHUB_API_BASE}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/compare/${encodeURIComponent(analyzedCommit)}...${encodeURIComponent(latestCommit)}`;
        const compareRes = await fetch(compareEndpoint, {
          headers: {
            "User-Agent": USER_AGENT,
            Accept: "application/vnd.github+json",
          },
          cache: "no-store",
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (compareRes.ok) {
          const data = (await compareRes.json()) as {
            files?: Array<{ filename?: string }>;
          };
          const prefix = targetKey === "." ? "" : `${targetKey}/`;
          fileChanged = (data.files ?? []).some((f) =>
            prefix ? Boolean(f.filename?.startsWith(prefix)) : Boolean(f.filename)
          );
        }
      } catch {
        // Repo already moved; compare failure is non-fatal
      }
    }

    const shortOld = analyzedCommit.slice(0, 7);
    const shortNew = latestCommit.slice(0, 7);
    const reason = fileChanged
      ? targetType === "file"
        ? `This file changed on "${branch}" (${shortOld} → ${shortNew}).`
        : `Files in "${targetKey}" changed on "${branch}" (${shortOld} → ${shortNew}).`
      : `Repository "${branch}" moved from ${shortOld} to ${shortNew} since this analysis.`;

    return {
      checked: true,
      isStale: true,
      repoMoved: true,
      fileChanged,
      analyzedCommit,
      latestCommit,
      reason,
    };
  } catch {
    return baseResult;
  }
}
