import type {
  AdapterAnalysisResult,
  AdapterContext,
  FrameworkAdapter,
} from '@/lib/parser/adapter';
import {
  isConfigFile,
  isTestFile,
  isTypeFile,
  readRootPackageJson,
} from './shared';

const EXPRESS_FOLDER_ROLES = new Map<string, string>([
  ['route', 'routes'],
  ['routes', 'routes'],
  ['router', 'routes'],
  ['routers', 'routes'],
  ['controller', 'controllers'],
  ['controllers', 'controllers'],
  ['middleware', 'middleware'],
  ['middlewares', 'middleware'],
  ['service', 'services'],
  ['services', 'services'],
  ['model', 'models'],
  ['models', 'models'],
  ['schema', 'models'],
  ['schemas', 'models'],
  ['entity', 'models'],
  ['entities', 'models'],
  ['config', 'config'],
  ['configs', 'config'],
  ['type', 'types'],
  ['types', 'types'],
  ['test', 'tests'],
  ['tests', 'tests'],
  ['spec', 'tests'],
  ['specs', 'tests'],
  ['__tests__', 'tests'],
]);

function classifyExpressFile(relativePath: string): string {
  const lower = relativePath.toLowerCase();

  if (isTestFile(relativePath)) return 'tests';
  if (isTypeFile(relativePath)) return 'types';
  if (isConfigFile(relativePath)) return 'config';

  // Directory convention from innermost folder outward, accepting singular and plural names
  const segments = lower.split('/');
  const folderSegments = segments.slice(0, -1);
  for (let i = folderSegments.length - 1; i >= 0; i--) {
    const mapped = EXPRESS_FOLDER_ROLES.get(folderSegments[i]);
    if (mapped) {
      return mapped;
    }
  }

  // Suffix fallback for feature-grouped Express repositories
  if (/\.(route|routes|router)\.[cm]?[jt]s$/.test(lower)) return 'routes';
  if (/\.controller\.[cm]?[jt]s$/.test(lower)) return 'controllers';
  if (/\.middleware\.[cm]?[jt]s$/.test(lower)) return 'middleware';
  if (/\.service\.[cm]?[jt]s$/.test(lower)) return 'services';
  if (/\.(model|schema|entity)\.[cm]?[jt]s$/.test(lower)) return 'models';

  // Conventional Express entry points at repository root, src/, or bin/
  if (
    /^(src\/)?(app|server|index|main)\.[cm]?[jt]sx?$/.test(lower) ||
    /^bin\/www(\.[cm]?[jt]s)?$/.test(lower)
  ) {
    return 'entry';
  }

  return 'generic';
}

export const expressAdapter: FrameworkAdapter = {
  name: 'express',

  matches(context: AdapterContext): boolean {
    const pkg = readRootPackageJson(context.repoPath);
    if (pkg) {
      if (pkg.dependencies.express) {
        return true;
      }
      // Avoid claiming React SPAs or middleware libraries that only list express in dev/peerDeps
      if (
        pkg.dependencies.react ||
        pkg.dependencies['react-dom'] ||
        pkg.devDependencies.express ||
        pkg.peerDependencies.express
      ) {
        return false;
      }
      return context.externalPackages.includes('express');
    }

    return context.externalPackages.includes('express');
  },

  classifyFile(relativePath: string): string | undefined {
    return classifyExpressFile(relativePath);
  },

  analyze(context: AdapterContext): AdapterAnalysisResult {
    const roles: Record<string, string> = {};
    for (const file of context.files) {
      roles[file.path] = classifyExpressFile(file.path);
    }
    // Express routes are assembled dynamically at runtime and are intentionally not extracted
    return { roles, routes: [] };
  },
};
