import * as path from 'node:path';
import type {
  CoverageReport,
  Edge,
  ExtractedRoute,
  ImportCoverage,
  ParserOptions,
  ParserResult,
  ReExportCoverage,
  UnresolvedImport,
} from './types';
import {
  fallbackAdapter,
  type AdapterContext,
  type FrameworkAdapter,
} from './adapter';
import { walkRepository } from './walker';
import { extractRepositoryModules } from './extractor';
import { ModuleResolver } from './resolver';
import {
  computeFanMetrics,
  deduplicateEdges,
  extractDistinctFolders,
} from './metrics';

export * from './types';
export * from './adapter';
export * from './walker';
export * from './extractor';
export * from './resolver';
export * from './metrics';

/**
 * Parses a repository on disk into files, edges, and comprehensive coverage.
 *
 * Standalone: imports no web framework, UI library, or database client.
 * Runs against any directory on disk with nothing else started.
 */
export async function parseRepository(
  repoPath: string,
  options?: ParserOptions
): Promise<ParserResult> {
  const absoluteRoot = path.resolve(repoPath);

  // 1. Walk repository structurally (select stage)
  await options?.onStage?.('select', 'Selecting TypeScript and JavaScript modules...');
  const { totalFound, parsedNodes, fileContents, skippedFiles } =
    walkRepository(absoluteRoot);

  await options?.onSelected?.({
    filesFound: totalFound,
    filesParsed: parsedNodes.length,
    filesSkipped: skippedFiles.length,
  });

  const parsedFilePathsSet = new Set(parsedNodes.map((n) => n.path));

  // 2. Extract AST imports, re-exports, dynamic imports, require() calls, and CommonJS exports (parse stage)
  await options?.onStage?.(
    'parse',
    `Parsing AST imports across ${parsedNodes.length} files (${skippedFiles.length} skipped)...`
  );
  const { rawImports, commonJsExports } = extractRepositoryModules(fileContents);

  // 3. Resolve imports
  const resolver = new ModuleResolver(absoluteRoot);

  const rawEdges: Edge[] = [];
  const unresolvedImports: UnresolvedImport[] = [];
  const externalPackagesSet = new Set<string>();

  let internalCount = 0;
  let externalCount = 0;
  let excludedCount = 0;
  let unresolvedCount = 0;

  let reExportsFound = 0;
  let reExportsResolved = 0;
  let reExportsUnresolved = 0;
  const reExportGaps: ReExportCoverage['gaps'] = [];

  for (const raw of rawImports) {
    if (raw.kind === 're-export') {
      reExportsFound++;
    }

    const resolved = resolver.resolve(
      raw.sourceFile,
      raw.specifier,
      raw.kind,
      raw.line
    );

    switch (resolved.status) {
      case 'internal': {
        if (resolved.targetFile && parsedFilePathsSet.has(resolved.targetFile)) {
          internalCount++;
          rawEdges.push({
            source: raw.sourceFile,
            target: resolved.targetFile,
            kind: raw.kind,
            specifier: raw.specifier,
          });
        } else {
          // Target was skipped from code modules (e.g. data JSON, declaration .d.ts, static asset)
          excludedCount++;
        }
        if (raw.kind === 're-export') {
          reExportsResolved++;
        }
        break;
      }
      case 'external': {
        externalCount++;
        if (resolved.externalPackage) {
          externalPackagesSet.add(resolved.externalPackage);
        }
        if (raw.kind === 're-export') {
          // A re-export of an external package resolved successfully
          reExportsResolved++;
        }
        break;
      }
      case 'excluded': {
        excludedCount++;
        if (raw.kind === 're-export') {
          reExportsResolved++;
        }
        break;
      }
      case 'unresolved': {
        unresolvedCount++;
        const reason = resolved.reason ?? 'Unknown resolution failure';
        unresolvedImports.push({
          sourceFile: raw.sourceFile,
          specifier: raw.specifier,
          kind: raw.kind,
          reason,
          line: raw.line,
        });
        if (raw.kind === 're-export') {
          reExportsUnresolved++;
          reExportGaps.push({
            sourceFile: raw.sourceFile,
            specifier: raw.specifier,
            reason,
            line: raw.line,
          });
        }
        break;
      }
    }
  }

  // 4. Deduplicate edges
  const edges = deduplicateEdges(rawEdges);

  // 5. Compute graph fan-in and fan-out pure metrics
  const filesWithMetrics = computeFanMetrics(parsedNodes, edges);

  // 6. Distinct folders
  const folders = extractDistinctFolders(filesWithMetrics);

  // 7. Aggregate skip reasons summary
  const skipReasonsSummary: Record<string, number> = {};
  for (const skipped of skippedFiles) {
    skipReasonsSummary[skipped.reason] =
      (skipReasonsSummary[skipped.reason] || 0) + 1;
  }

  // 8. Coverage report
  const importCoverage: ImportCoverage = {
    total: rawImports.length,
    internal: internalCount,
    external: externalCount,
    excluded: excludedCount,
    unresolved: unresolvedCount,
  };

  const reExportCoverage: ReExportCoverage = {
    found: reExportsFound,
    resolved: reExportsResolved,
    unresolved: reExportsUnresolved,
    gaps: reExportGaps,
  };

  const coverage: CoverageReport = {
    filesFound: totalFound,
    filesParsed: filesWithMetrics.length,
    filesSkipped: skippedFiles.length,
    skippedFiles,
    skipReasonsSummary,
    imports: importCoverage,
    reExports: reExportCoverage,
    unresolvedImports,
    externalPackages: Array.from(externalPackagesSet).sort(),
  };

  // 9. Adapter detection (fixed order, first match wins) and role/route extraction
  const adapterContext: AdapterContext = {
    repoPath: absoluteRoot,
    files: filesWithMetrics,
    fileContents,
    externalPackages: coverage.externalPackages,
  };

  let matchedAdapter: FrameworkAdapter = fallbackAdapter;
  const candidates: readonly FrameworkAdapter[] =
    options?.adapters && options.adapters.length > 0
      ? options.adapters
      : options?.adapter
      ? [options.adapter]
      : [];

  for (const candidate of candidates) {
    if (await candidate.matches(adapterContext)) {
      matchedAdapter = candidate;
      break;
    }
  }

  let rolesByPath: Record<string, string> = {};
  let routes: ExtractedRoute[] = [];

  if (matchedAdapter.analyze) {
    const analyzed = await matchedAdapter.analyze(adapterContext);
    rolesByPath = analyzed.roles;
    routes = analyzed.routes;
  } else {
    for (const file of filesWithMetrics) {
      const role = matchedAdapter.classifyFile(
        file.path,
        fileContents.get(file.path)
      );
      if (role) {
        rolesByPath[file.path] = role;
      }
    }
  }

  const filesWithRoles = filesWithMetrics.map((file) => {
    const role = rolesByPath[file.path];
    const cjsExports = commonJsExports.get(file.path);
    return {
      ...file,
      ...(role ? { role } : {}),
      ...(cjsExports && cjsExports.length > 0 ? { exports: cjsExports } : {}),
    };
  });

  return {
    repoPath: absoluteRoot,
    files: filesWithRoles,
    edges,
    coverage,
    folders,
    framework: matchedAdapter.name,
    routes,
  };
}
