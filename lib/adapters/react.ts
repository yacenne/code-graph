import type {
  AdapterAnalysisResult,
  AdapterContext,
  FrameworkAdapter,
} from '@/lib/parser/adapter';
import {
  getBaseNameWithoutExtension,
  getFileName,
  isConfigFile,
  isTestFile,
  isTypeFile,
  readRootPackageJson,
} from './shared';

function classifyReactFile(relativePath: string): string {
  const lower = relativePath.toLowerCase();
  const fileName = getFileName(relativePath);
  const baseName = getBaseNameWithoutExtension(lower);

  if (isTestFile(relativePath)) return 'tests';
  if (isConfigFile(relativePath)) return 'config';
  if (isTypeFile(relativePath)) return 'types';

  if (
    /^(src\/)?(main|index|app)\.[cm]?[jt]sx?$/.test(lower) ||
    lower.includes('/pages/') ||
    lower.startsWith('pages/') ||
    lower.includes('/routes/') ||
    lower.startsWith('routes/')
  ) {
    return 'pages-routes';
  }

  if (
    /^use[A-Z_-]/.test(fileName) ||
    lower.includes('/hooks/') ||
    lower.startsWith('hooks/')
  ) {
    return 'hooks';
  }

  if (
    lower.includes('/context/') ||
    lower.includes('/contexts/') ||
    lower.includes('/store/') ||
    lower.includes('/stores/') ||
    /\.(context|store)\.[cm]?[jt]sx?$/.test(lower) ||
    baseName.endsWith('context') ||
    baseName.endsWith('store')
  ) {
    return 'state';
  }

  if (
    lower.endsWith('.tsx') ||
    lower.endsWith('.jsx') ||
    lower.includes('/components/') ||
    lower.startsWith('components/')
  ) {
    return 'components';
  }

  return 'generic';
}

export const reactAdapter: FrameworkAdapter = {
  name: 'react',

  matches(context: AdapterContext): boolean {
    const pkg = readRootPackageJson(context.repoPath);
    if (!pkg) return false;
    // Require runtime dependencies so framework-agnostic libraries with react in peer/devDeps stay generic
    return Boolean(pkg.dependencies.react) && Boolean(pkg.dependencies['react-dom']);
  },

  classifyFile(relativePath: string): string | undefined {
    return classifyReactFile(relativePath);
  },

  analyze(context: AdapterContext): AdapterAnalysisResult {
    const roles: Record<string, string> = {};
    for (const file of context.files) {
      roles[file.path] = classifyReactFile(file.path);
    }
    return { roles, routes: [] };
  },
};
