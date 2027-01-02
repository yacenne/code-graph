import type { FileNode } from '@/lib/parser/types';
import {
  deriveRailCategories,
  getRoleDefinition,
  resolveFileRoleId,
  type RailCategory,
} from '@/lib/adapters/taxonomy';

export type FileCategory = RailCategory;

/**
 * Classifies a file into its framework-specific role ID.
 * Reads the adapter-assigned role when present, falling back to generic taxonomy rules.
 */
export function classifyFileCategory(
  filePath: string,
  framework?: string | null,
  assignedRole?: string | null,
  roleSource?: 'adapter' | 'ai'
): string {
  return resolveFileRoleId(
    { path: filePath, role: assignedRole ?? undefined, roleSource },
    framework
  );
}

/**
 * Looks up display name and color for a role ID in a given framework.
 */
export function getCategoryDisplay(
  roleId: string,
  framework?: string | null
): { name: string; color: string; isGeneric: boolean } {
  const def = getRoleDefinition(framework, roleId);
  return {
    name: def.name,
    color: def.color,
    isGeneric: Boolean(def.isGeneric),
  };
}

/**
 * Derives the ordered list of rail categories with counts from a FileNode list.
 * Order is strictly the framework's fixed reading order.
 */
export function deriveCategories(
  files: readonly FileNode[],
  framework?: string | null
): FileCategory[] {
  return deriveRailCategories(files, framework);
}
