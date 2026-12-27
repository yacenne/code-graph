import type {
  AdapterAnalysisResult,
  AdapterContext,
  FrameworkAdapter,
} from '@/lib/parser/adapter';
import { isConfigFile, isTestFile, isTypeFile } from './shared';

function classifyGenericFile(relativePath: string): string {
  if (isTestFile(relativePath)) return 'tests';
  if (isTypeFile(relativePath)) return 'types';
  if (isConfigFile(relativePath)) return 'config';
  return 'core';
}

export const genericAdapter: FrameworkAdapter = {
  name: 'generic',
  matches: () => true,
  classifyFile: (relativePath: string) => classifyGenericFile(relativePath),
  analyze(context: AdapterContext): AdapterAnalysisResult {
    const roles: Record<string, string> = {};
    for (const file of context.files) {
      roles[file.path] = classifyGenericFile(file.path);
    }
    return { roles, routes: [] };
  },
};
