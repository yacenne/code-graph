import * as crypto from "node:crypto";

export interface FolderHashFileEntry {
  path: string;
  hash: string;
}

/**
 * Computes a deterministic content hash for a folded folder node over
 * its contained files' content hashes and its external edge relationships.
 */
export function computeFolderExplanationHash(
  dir: string,
  files: readonly FolderHashFileEntry[],
  incomingNeighbors: readonly string[],
  outgoingNeighbors: readonly string[]
): string {
  const sortedFiles = [...files]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((f) => `${f.path}:${f.hash}`);
  const sortedIncoming = Array.from(new Set(incomingNeighbors)).sort();
  const sortedOutgoing = Array.from(new Set(outgoingNeighbors)).sort();

  const payload = JSON.stringify({
    dir,
    files: sortedFiles,
    incoming: sortedIncoming,
    outgoing: sortedOutgoing,
  });

  return crypto.createHash("sha256").update(payload).digest("hex");
}
