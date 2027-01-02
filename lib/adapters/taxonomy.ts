import type { FileNode } from '@/lib/parser/types';

/**
 * Pure, browser-safe rail taxonomy and framework role metadata.
 * Kept separate from framework adapters so client components never
 * pull parser or filesystem modules into the browser bundle.
 */

export type FrameworkId = 'nextjs' | 'nestjs' | 'express' | 'react' | 'generic';

export interface RoleDefinition {
  /** Role slug stored in file_roles and FileNode.role */
  readonly id: string;
  /** Concrete display label shown in the left rail and detail pane */
  readonly name: string;
  /** Color token (avoids green/amber reserved for edge direction) */
  readonly color: string;
  /** True when files with this role are reached by the framework runtime rather than imports */
  readonly isEntryRole: boolean;
  /** True for the fallback/unidentified bucket */
  readonly isGeneric?: boolean;
  /** True for core framework roles that always appear in the rail in fixed order */
  readonly primary?: boolean;
}

export interface FrameworkTaxonomy {
  readonly id: FrameworkId;
  readonly displayName: string;
  readonly roles: readonly RoleDefinition[];
}

export interface RailCategory {
  id: string;
  name: string;
  color: string;
  count: number;
}

/**
 * Ordered reading-order taxonomies per framework:
 * routable surfaces first, then layers behind them, then plumbing.
 */
export const FRAMEWORK_TAXONOMIES: Record<FrameworkId, FrameworkTaxonomy> = {
  nextjs: {
    id: 'nextjs',
    displayName: 'Next.js',
    roles: [
      { id: 'page-routes', name: 'Page routes', color: '#0ea5e9', isEntryRole: true, primary: true },
      { id: 'api-endpoints', name: 'API endpoints', color: '#8b5cf6', isEntryRole: true, primary: true },
      { id: 'server-actions', name: 'Server actions', color: '#6366f1', isEntryRole: true, primary: true },
      { id: 'layouts-middleware', name: 'Layouts & middleware', color: '#06b6d4', isEntryRole: true },
      { id: 'components', name: 'Components', color: '#38bdf8', isEntryRole: false },
      { id: 'config', name: 'Config', color: '#94a3b8', isEntryRole: true },
      { id: 'types', name: 'Types', color: '#14b8a6', isEntryRole: false },
      { id: 'tests', name: 'Tests', color: '#64748b', isEntryRole: false },
      { id: 'generic', name: 'Generic', color: '#71717a', isEntryRole: false, isGeneric: true },
    ],
  },
  nestjs: {
    id: 'nestjs',
    displayName: 'NestJS',
    roles: [
      { id: 'controllers', name: 'Controllers', color: '#0ea5e9', isEntryRole: true, primary: true },
      { id: 'services', name: 'Services', color: '#3b82f6', isEntryRole: false, primary: true },
      { id: 'modules', name: 'Modules', color: '#8b5cf6', isEntryRole: true, primary: true },
      { id: 'entities', name: 'Entities', color: '#14b8a6', isEntryRole: false, primary: true },
      { id: 'dtos', name: 'DTOs', color: '#06b6d4', isEntryRole: false },
      { id: 'middleware-guards', name: 'Guards & middleware', color: '#6366f1', isEntryRole: true },
      { id: 'entry', name: 'Bootstrap & config', color: '#94a3b8', isEntryRole: true },
      { id: 'types', name: 'Types', color: '#14b8a6', isEntryRole: false },
      { id: 'tests', name: 'Tests', color: '#64748b', isEntryRole: false },
      { id: 'generic', name: 'Generic', color: '#71717a', isEntryRole: false, isGeneric: true },
    ],
  },
  express: {
    id: 'express',
    displayName: 'Express',
    roles: [
      { id: 'routes', name: 'Routes', color: '#0ea5e9', isEntryRole: true, primary: true },
      { id: 'controllers', name: 'Controllers', color: '#3b82f6', isEntryRole: false, primary: true },
      { id: 'middleware', name: 'Middleware', color: '#6366f1', isEntryRole: true, primary: true },
      { id: 'services', name: 'Services', color: '#8b5cf6', isEntryRole: false, primary: true },
      { id: 'models', name: 'Models', color: '#14b8a6', isEntryRole: false, primary: true },
      { id: 'entry', name: 'Entry', color: '#94a3b8', isEntryRole: true },
      { id: 'config', name: 'Config', color: '#06b6d4', isEntryRole: true },
      { id: 'types', name: 'Types', color: '#38bdf8', isEntryRole: false },
      { id: 'tests', name: 'Tests', color: '#64748b', isEntryRole: false },
      { id: 'generic', name: 'Generic', color: '#71717a', isEntryRole: false, isGeneric: true },
    ],
  },
  react: {
    id: 'react',
    displayName: 'React',
    roles: [
      { id: 'pages-routes', name: 'Pages & entry', color: '#0ea5e9', isEntryRole: true, primary: true },
      { id: 'components', name: 'Components', color: '#38bdf8', isEntryRole: false, primary: true },
      { id: 'hooks', name: 'Hooks', color: '#8b5cf6', isEntryRole: false, primary: true },
      { id: 'state', name: 'State & context', color: '#6366f1', isEntryRole: false },
      { id: 'config', name: 'Config', color: '#94a3b8', isEntryRole: true },
      { id: 'types', name: 'Types', color: '#14b8a6', isEntryRole: false },
      { id: 'tests', name: 'Tests', color: '#64748b', isEntryRole: false },
      { id: 'generic', name: 'Generic', color: '#71717a', isEntryRole: false, isGeneric: true },
    ],
  },
  generic: {
    id: 'generic',
    displayName: 'None (Generic)',
    roles: [
      { id: 'config', name: 'Config', color: '#94a3b8', isEntryRole: true },
      { id: 'core', name: 'Modules', color: '#3b82f6', isEntryRole: false, isGeneric: true, primary: true },
      { id: 'types', name: 'Types', color: '#14b8a6', isEntryRole: false },
      { id: 'tests', name: 'Tests', color: '#64748b', isEntryRole: false },
    ],
  },
};

/**
 * Non-structural roles that the AI classifier is permitted to assign to
 * files that no framework adapter matched. Never includes page, route, or controller.
 */
export const AI_ROLE_DEFINITIONS: readonly RoleDefinition[] = [
  { id: 'service', name: 'Service', color: '#3b82f6', isEntryRole: false },
  { id: 'repository', name: 'Repository', color: '#6366f1', isEntryRole: false },
  { id: 'model', name: 'Model', color: '#14b8a6', isEntryRole: false },
  { id: 'util', name: 'Util', color: '#06b6d4', isEntryRole: false },
  { id: 'config', name: 'Config (AI)', color: '#94a3b8', isEntryRole: false },
  { id: 'component', name: 'Component', color: '#38bdf8', isEntryRole: false },
  { id: 'hook', name: 'Hook', color: '#8b5cf6', isEntryRole: false },
];

const AI_ROLE_MAP = new Map<string, RoleDefinition>(
  AI_ROLE_DEFINITIONS.map((r) => [r.id, r])
);

export function normalizeFrameworkId(framework?: string | null): FrameworkId {
  if (
    framework === 'nextjs' ||
    framework === 'nestjs' ||
    framework === 'express' ||
    framework === 'react' ||
    framework === 'generic'
  ) {
    return framework;
  }
  return 'generic';
}

export function getFrameworkTaxonomy(framework?: string | null): FrameworkTaxonomy {
  return FRAMEWORK_TAXONOMIES[normalizeFrameworkId(framework)];
}

export function getFallbackRoleId(framework?: string | null): string {
  const taxonomy = getFrameworkTaxonomy(framework);
  const genericRole = taxonomy.roles.find((r) => r.isGeneric);
  return genericRole?.id ?? taxonomy.roles[taxonomy.roles.length - 1]?.id ?? 'core';
}

/**
 * Resolves the effective role ID for a file within a framework taxonomy.
 * Pure fallback when a stored file row predates adapter classification.
 */
export function resolveFileRoleId(
  file: Pick<FileNode, 'path' | 'role' | 'roleSource'>,
  framework?: string | null
): string {
  const taxonomy = getFrameworkTaxonomy(framework);
  if (file.roleSource === 'ai' && file.role && AI_ROLE_MAP.has(file.role)) {
    return file.role === 'config' ? 'ai:config' : file.role;
  }
  if (file.role && taxonomy.roles.some((r) => r.id === file.role)) {
    return file.role;
  }
  if (file.role && AI_ROLE_MAP.has(file.role)) {
    return file.role;
  }

  // Generic path fallback for legacy/unclassified rows
  const lower = file.path.toLowerCase();
  const hasRole = (id: string) => taxonomy.roles.some((r) => r.id === id);

  if (
    hasRole('tests') &&
    (lower.includes('.test.') ||
      lower.includes('.spec.') ||
      lower.includes('/__tests__/') ||
      lower.includes('/tests/'))
  ) {
    return 'tests';
  }
  if (
    hasRole('types') &&
    (lower.endsWith('.d.ts') ||
      lower.endsWith('/types.ts') ||
      lower.includes('/types/'))
  ) {
    return 'types';
  }
  if (hasRole('config') && lower.includes('.config.')) {
    return 'config';
  }

  return getFallbackRoleId(framework);
}

export function getRoleDefinition(
  framework: string | null | undefined,
  roleId: string | null | undefined
): RoleDefinition {
  if (roleId === 'ai:config') {
    return AI_ROLE_MAP.get('config')!;
  }
  const taxonomy = getFrameworkTaxonomy(framework);
  const matched = roleId ? taxonomy.roles.find((r) => r.id === roleId) : undefined;
  if (matched) return matched;

  if (roleId && AI_ROLE_MAP.has(roleId)) {
    return AI_ROLE_MAP.get(roleId)!;
  }

  const fallbackId = getFallbackRoleId(framework);
  return (
    taxonomy.roles.find((r) => r.id === fallbackId) ?? {
      id: 'core',
      name: 'Modules',
      color: '#3b82f6',
      isEntryRole: false,
      isGeneric: true,
    }
  );
}

export function isEntryRole(
  framework: string | null | undefined,
  roleId: string | null | undefined
): boolean {
  return getRoleDefinition(framework, roleId).isEntryRole;
}

/**
 * Derives left-rail categories in the framework's fixed reading order.
 * Primary framework roles remain visible in fixed order; plumbing roles
 * appear when non-zero.
 */
export function deriveRailCategories(
  files: readonly FileNode[],
  framework?: string | null
): RailCategory[] {
  const taxonomy = getFrameworkTaxonomy(framework);
  const counts = new Map<string, number>();

  for (const file of files) {
    const roleId = resolveFileRoleId(file, taxonomy.id);
    counts.set(roleId, (counts.get(roleId) ?? 0) + 1);
  }

  const result: RailCategory[] = [];
  const emittedIds = new Set<string>();
  for (const role of taxonomy.roles) {
    const count = counts.get(role.id) ?? 0;
    if (role.primary || count > 0) {
      result.push({
        id: role.id,
        name: role.name,
        color: role.color,
        count,
      });
      emittedIds.add(role.id);
    }
  }

  for (const aiRole of AI_ROLE_DEFINITIONS) {
    const key = aiRole.id === 'config' ? 'ai:config' : aiRole.id;
    const count = counts.get(key) ?? 0;
    if (count > 0 && !emittedIds.has(key)) {
      result.push({
        id: key,
        name: aiRole.name,
        color: aiRole.color,
        count,
      });
      emittedIds.add(key);
    }
  }

  return result;
}
