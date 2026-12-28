import type { FileNode, ParserResult } from '@/lib/parser/types';
import {
  AI_ROLE_DEFINITIONS,
  getFrameworkTaxonomy,
  getRoleDefinition,
  resolveFileRoleId,
} from '@/lib/adapters/taxonomy';
import type { FoldingResult, FoldedNodeData } from './folding';
import type { FileCategory } from './categories';

export interface FileKindInfo {
  categoryId: string;
  name: string;
  color: string;
  isConvention: boolean;
}

export interface ConnectedFileItem {
  path: string;
  fileName: string;
  file?: FileNode;
  kind: FileKindInfo;
  nodeId?: string;
  folder?: string;
}

export interface FileDetailData {
  file: FileNode;
  kind: FileKindInfo;
  nodeId: string;
  dependencies: ConnectedFileItem[];
  dependents: ConnectedFileItem[];
}

export interface FolderCategoryGroup {
  category: FileCategory;
  count: number;
  files: FileNode[];
}

export interface FolderDetailData {
  node: FoldedNodeData;
  groups: FolderCategoryGroup[];
}

export interface RepoSummaryData {
  name: string;
  framework: string;
  frameworkId: string;
  fileCount: number;
  importCount: number;
  routeCount: number;
  unidentifiedCount: number;
  mostDependedFiles: FileNode[];
  readingStartFiles: FileNode[];
}

/**
 * Identifies the concrete role of a file within the detected framework taxonomy.
 * Pure function over parser/adapter output.
 */
export function identifyFileKind(
  filePath: string,
  framework?: string | null,
  assignedRole?: string | null,
  roleSource?: 'adapter' | 'ai'
): FileKindInfo {
  const roleId = resolveFileRoleId(
    { path: filePath, role: assignedRole ?? undefined, roleSource },
    framework
  );
  const roleDef = getRoleDefinition(framework, roleId);

  return {
    categoryId: roleDef.id,
    name: roleDef.name,
    color: roleDef.color,
    isConvention: !roleDef.isGeneric,
  };
}

/**
 * Computes repository summary data for the detail pane's resting state.
 * Pure function over ParserResult.
 */
export function computeRepoSummary(
  data: ParserResult,
  repositoryName = 'Repository'
): RepoSummaryData {
  const fileCount = data.files.length;
  const importCount = data.coverage?.imports?.total ?? data.edges.length;
  const routeCount = data.routes?.length ?? 0;

  const taxonomy = getFrameworkTaxonomy(data.framework);

  let unidentifiedCount = 0;
  for (const f of data.files) {
    if (!identifyFileKind(f.path, taxonomy.id, f.role, f.roleSource).isConvention) {
      unidentifiedCount++;
    }
  }

  const mostDependedFiles = data.files
    .filter((f) => f.fanIn > 0)
    .sort((a, b) => b.fanIn - a.fanIn || b.fanOut - a.fanOut || a.path.localeCompare(b.path));

  const readingStartFiles = data.files
    .filter((f) => f.fanIn === 0)
    .sort((a, b) => b.fanOut - a.fanOut || a.path.localeCompare(b.path));

  return {
    name: repositoryName,
    framework: taxonomy.displayName,
    frameworkId: taxonomy.id,
    fileCount,
    importCount,
    routeCount,
    unidentifiedCount,
    mostDependedFiles,
    readingStartFiles,
  };
}

/**
 * Derives detailed connectivity and metadata for a selected file.
 * Guaranteed: dependencies.length === file.fanOut, dependents.length === file.fanIn.
 * Pure function.
 */
export function computeFileDetail(
  filePath: string,
  data: ParserResult,
  folding: FoldingResult
): FileDetailData | null {
  const file = data.files.find((f) => f.path === filePath);
  if (!file) {
    return null;
  }

  const fileMap = new Map<string, FileNode>();
  for (const f of data.files) {
    fileMap.set(f.path, f);
  }

  const dependencyTargetPaths = Array.from(
    new Set(
      data.edges
        .filter((e) => e.source === filePath)
        .map((e) => e.target)
    )
  ).sort();

  const dependencies: ConnectedFileItem[] = dependencyTargetPaths.map((targetPath) => {
    const targetFile = fileMap.get(targetPath);
    const kind = identifyFileKind(targetPath, data.framework, targetFile?.role, targetFile?.roleSource);
    const nodeId = folding.fileToNodeId.get(targetPath);
    const fileName = targetPath.includes('/')
      ? targetPath.slice(targetPath.lastIndexOf('/') + 1)
      : targetPath;

    return {
      path: targetPath,
      fileName,
      file: targetFile,
      kind,
      nodeId,
      folder: targetFile?.folder,
    };
  });

  const dependentSourcePaths = Array.from(
    new Set(
      data.edges
        .filter((e) => e.target === filePath)
        .map((e) => e.source)
    )
  ).sort();

  const dependents: ConnectedFileItem[] = dependentSourcePaths.map((sourcePath) => {
    const sourceFile = fileMap.get(sourcePath);
    const kind = identifyFileKind(sourcePath, data.framework, sourceFile?.role, sourceFile?.roleSource);
    const nodeId = folding.fileToNodeId.get(sourcePath);
    const fileName = sourcePath.includes('/')
      ? sourcePath.slice(sourcePath.lastIndexOf('/') + 1)
      : sourcePath;

    return {
      path: sourcePath,
      fileName,
      file: sourceFile,
      kind,
      nodeId,
      folder: sourceFile?.folder,
    };
  });

  return {
    file,
    kind: identifyFileKind(file.path, data.framework, file.role, file.roleSource),
    nodeId: folding.fileToNodeId.get(filePath) ?? '',
    dependencies,
    dependents,
  };
}

/**
 * Derives role breakdown and file list for a selected folder node,
 * ordered strictly in the framework's fixed reading order.
 */
export function computeFolderDetail(
  nodeId: string,
  folding: FoldingResult,
  framework?: string | null
): FolderDetailData | null {
  const node = folding.nodeMap.get(nodeId);
  if (!node) {
    return null;
  }

  const taxonomy = getFrameworkTaxonomy(framework);
  const categoryGroupsMap = new Map<string, FileNode[]>();

  for (const f of node.files) {
    const roleId = resolveFileRoleId(f, taxonomy.id);
    const existing = categoryGroupsMap.get(roleId);
    if (existing) {
      existing.push(f);
    } else {
      categoryGroupsMap.set(roleId, [f]);
    }
  }

  const groups: FolderCategoryGroup[] = [];
  const emittedIds = new Set<string>();

  for (const role of taxonomy.roles) {
    const files = categoryGroupsMap.get(role.id);
    if (files && files.length > 0) {
      groups.push({
        category: {
          id: role.id,
          name: role.name,
          color: role.color,
          count: files.length,
        },
        count: files.length,
        files: [...files].sort((a, b) => a.path.localeCompare(b.path)),
      });
      emittedIds.add(role.id);
    }
  }

  for (const aiRole of AI_ROLE_DEFINITIONS) {
    const key = aiRole.id === 'config' ? 'ai:config' : aiRole.id;
    if (emittedIds.has(key)) continue;
    const files = categoryGroupsMap.get(key);
    if (files && files.length > 0) {
      groups.push({
        category: {
          id: key,
          name: aiRole.name,
          color: aiRole.color,
          count: files.length,
        },
        count: files.length,
        files: [...files].sort((a, b) => a.path.localeCompare(b.path)),
      });
      emittedIds.add(key);
    }
  }

  return {
    node,
    groups,
  };
}
