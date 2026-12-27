import type { ExtractedRoute, FileNode } from './types';

/**
 * Pluggable adapter interface for framework knowledge.
 * The parser contains zero framework-specific checks; framework
 * awareness is isolated entirely behind this interface.
 */

export interface AdapterContext {
  /** Absolute path of the repository root on disk */
  repoPath: string;
  /** Parsed internal code files */
  files: readonly FileNode[];
  /** Raw source contents keyed by relative POSIX file path */
  fileContents: ReadonlyMap<string, string>;
  /** Distinct external package names encountered during import resolution */
  externalPackages: readonly string[];
}

export interface AdapterAnalysisResult {
  /** Role identifier assigned per relative file path */
  roles: Record<string, string>;
  /** Exact routes recovered from parsed syntax */
  routes: ExtractedRoute[];
}

export interface FrameworkAdapter {
  /** Identifier name of the adapter */
  readonly name: string;
  /**
   * Determines whether the repository matches this adapter.
   * Evaluated in fixed order; first match wins.
   */
  matches(context: AdapterContext): boolean | Promise<boolean>;
  /**
   * Classifies a file into an adapter-defined role,
   * or returns undefined if the file has no special role.
   */
  classifyFile(relativePath: string, content?: string): string | undefined;
  /**
   * Optional full-repository analysis producing file roles and exact routes.
   */
  analyze?(context: AdapterContext): AdapterAnalysisResult | Promise<AdapterAnalysisResult>;
  /**
   * Optional custom entry point seeds for structural traversal if needed.
   */
  getEntryPoints?(allFiles: string[]): string[];
}

/**
 * Fallback adapter assuming no framework.
 * Treats all files generically and performs no framework-specific classifications.
 */
export const fallbackAdapter: FrameworkAdapter = {
  name: 'generic',
  matches: () => true,
  classifyFile: () => undefined,
  analyze: () => ({ roles: {}, routes: [] }),
  getEntryPoints: () => [],
};
