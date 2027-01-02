import * as fs from 'node:fs';
import * as path from 'node:path';

export interface PackageJsonSummary {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
}

export function readRootPackageJson(repoPath: string): PackageJsonSummary | null {
  const pkgPath = path.join(repoPath, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    return null;
  }

  try {
    const raw = fs.readFileSync(pkgPath, 'utf-8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      dependencies: isStringMap(parsed.dependencies) ? parsed.dependencies : {},
      devDependencies: isStringMap(parsed.devDependencies) ? parsed.devDependencies : {},
      peerDependencies: isStringMap(parsed.peerDependencies) ? parsed.peerDependencies : {},
    };
  } catch {
    return null;
  }
}

function isStringMap(value: unknown): value is Record<string, string> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hasAnyRootFile(repoPath: string, fileNames: readonly string[]): boolean {
  return fileNames.some((name) => fs.existsSync(path.join(repoPath, name)));
}

export function getFileName(relativePath: string): string {
  const idx = relativePath.lastIndexOf('/');
  return idx === -1 ? relativePath : relativePath.slice(idx + 1);
}

export function getBaseNameWithoutExtension(relativePath: string): string {
  const name = getFileName(relativePath);
  const dotIdx = name.lastIndexOf('.');
  return dotIdx === -1 ? name : name.slice(0, dotIdx);
}

export function isTestFile(relativePath: string): boolean {
  const lower = relativePath.toLowerCase();
  return (
    /\.((test|spec|e2e-spec)\.[cm]?[jt]sx?)$/.test(lower) ||
    lower.includes('/__tests__/') ||
    lower.startsWith('__tests__/') ||
    lower.includes('/tests/') ||
    lower.startsWith('tests/') ||
    lower.includes('/test/') ||
    lower.startsWith('test/')
  );
}

export function isTypeFile(relativePath: string): boolean {
  const lower = relativePath.toLowerCase();
  return (
    lower.endsWith('.d.ts') ||
    lower.endsWith('.d.mts') ||
    lower.endsWith('.d.cts') ||
    lower === 'types.ts' ||
    lower.endsWith('/types.ts') ||
    lower.endsWith('/types.mts') ||
    lower.includes('/types/') ||
    lower.startsWith('types/') ||
    /\.interface\.[cm]?[jt]s$/.test(lower) ||
    /\.enum\.[cm]?[jt]s$/.test(lower)
  );
}

export function isConfigFile(relativePath: string): boolean {
  const name = getFileName(relativePath).toLowerCase();
  return /\.config\.[cm]?[jt]sx?$/.test(name);
}

/**
 * Joins URL segments into a normalized leading-slash route pattern.
 */
export function normalizeRoutePath(segments: readonly string[]): string {
  const cleaned: string[] = [];
  for (const segment of segments) {
    for (const part of segment.split('/')) {
      const trimmed = part.trim();
      if (trimmed.length > 0) {
        cleaned.push(trimmed);
      }
    }
  }
  return cleaned.length === 0 ? '/' : `/${cleaned.join('/')}`;
}
