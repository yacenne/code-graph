import type { SupabaseClient } from "@supabase/supabase-js";
import { createServerClient } from "@/lib/supabase/server";
import type {
  CoverageReport,
  Edge,
  EdgeKind,
  ExtractedRoute,
  FileNode,
  ParserResult,
} from "@/lib/parser/types";

export interface AnalysisItem {
  id: string;
  organization_id: string;
  project_id: string;
  status: "pending" | "analyzing" | "completed" | "failed" | string;
  stage: string;
  stage_message: string | null;
  failed_stage: string | null;
  framework?: string | null;
  commit_hash: string | null;
  branch: string | null;
  file_count: number;
  edge_count: number;
  coverage_percent: number;
  coverage_report: CoverageReport | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  projects: {
    id: string;
    name: string;
    repo_url: string;
  } | null;
}

const ANALYSIS_SELECT_COLUMNS = `
  id,
  organization_id,
  project_id,
  status,
  stage,
  stage_message,
  failed_stage,
  framework,
  commit_hash,
  branch,
  file_count,
  edge_count,
  coverage_percent,
  coverage_report,
  error_message,
  created_at,
  updated_at,
  projects (
    id,
    name,
    repo_url
  )
`;

/**
 * Reads all analyses visible to the active session.
 * 
 * Strict Constraint (Phase 2):
 * The application query does NOT filter by organization.
 * Postgres Row-Level Security reads the active organization claim
 * off the auth token and guarantees tenant isolation at the database layer.
 */
export async function getAnalyses(): Promise<AnalysisItem[]> {
  const supabase = await createServerClient();

  const { data, error } = await supabase
    .from("analyses")
    .select(ANALYSIS_SELECT_COLUMNS)
    .order("created_at", { ascending: false })
    .limit(100);

  if (error) {
    console.error("[Cartograph] Failed to fetch analyses via Supabase client:", error.message, error);
    return [];
  }

  return (data as unknown as AnalysisItem[]) ?? [];
}

/**
 * Reads a single analysis visible to the active session (enforced by RLS).
 */
export async function getAnalysisById(
  analysisId: string,
  supabaseClient?: SupabaseClient
): Promise<AnalysisItem | null> {
  const supabase = supabaseClient ?? (await createServerClient());

  const { data, error } = await supabase
    .from("analyses")
    .select(ANALYSIS_SELECT_COLUMNS)
    .eq("id", analysisId)
    .maybeSingle();

  if (error) {
    console.error("[Cartograph] Failed to fetch analysis by ID:", error);
    return null;
  }

  return (data as unknown as AnalysisItem) ?? null;
}

interface StoredFileRow {
  id: string;
  path: string;
  folder: string;
  extension: string;
  lines: number;
  hash: string;
  fan_in: number;
  fan_out: number;
}

interface StoredEdgeRow {
  source_file_id: string;
  target_file_id: string;
  kind: string;
  specifier: string;
}

interface StoredFileRoleRow {
  file_id: string;
  role: string;
  source?: string | null;
}

export interface CachedExplanationItem {
  targetType: "file" | "folder";
  targetKey: string;
  content: string;
  contentHash: string;
  model: string;
  updatedAt: string;
}

interface StoredRouteRow {
  file_id: string;
  method: string;
  path: string;
  line: number | null;
}

async function fetchAllRange<T>(
  queryPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>
): Promise<T[]> {
  const pageSize = 1000;
  const rows: T[] = [];
  let from = 0;

  while (true) {
    const { data, error } = await queryPage(from, from + pageSize - 1);
    if (error) {
      throw new Error(error.message);
    }
    if (!data || data.length === 0) {
      break;
    }
    rows.push(...data);
    if (data.length < pageSize) {
      break;
    }
    from += pageSize;
  }

  return rows;
}

/**
 * Reconstructs a full ParserResult from stored Postgres rows for a completed analysis.
 */
export async function getAnalysisGraphData(
  analysisId: string,
  supabaseClient?: SupabaseClient
): Promise<{ analysis: AnalysisItem; data: ParserResult } | null> {
  const supabase = supabaseClient ?? (await createServerClient());
  const analysis = await getAnalysisById(analysisId, supabase);

  if (!analysis) {
    return null;
  }

  const [fileRows, edgeRows, roleRows, routeRows] = await Promise.all([
    fetchAllRange<StoredFileRow>((from, to) =>
      supabase
        .from("files")
        .select("id, path, folder, extension, lines, hash, fan_in, fan_out")
        .eq("analysis_id", analysisId)
        .order("path", { ascending: true })
        .range(from, to)
    ),
    fetchAllRange<StoredEdgeRow>((from, to) =>
      supabase
        .from("edges")
        .select("source_file_id, target_file_id, kind, specifier")
        .eq("analysis_id", analysisId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllRange<StoredFileRoleRow>((from, to) =>
      supabase
        .from("file_roles")
        .select("file_id, role, source")
        .eq("analysis_id", analysisId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllRange<StoredRouteRow>((from, to) =>
      supabase
        .from("routes")
        .select("file_id, method, path, line")
        .eq("analysis_id", analysisId)
        .order("path", { ascending: true })
        .order("method", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    ),
  ]);

  const roleByFileId = new Map<string, { role: string; source?: "adapter" | "ai" }>();
  for (const row of roleRows) {
    roleByFileId.set(row.file_id, {
      role: row.role,
      source: row.source === "ai" ? "ai" : "adapter",
    });
  }

  const pathById = new Map<string, string>();
  const foldersSet = new Set<string>();
  const files: FileNode[] = fileRows.map((row) => {
    pathById.set(row.id, row.path);
    const folder = row.folder || ".";
    foldersSet.add(folder);
    const roleEntry = roleByFileId.get(row.id);
    return {
      path: row.path,
      folder,
      extension: row.extension,
      lines: row.lines,
      hash: row.hash,
      fanIn: row.fan_in,
      fanOut: row.fan_out,
      ...(roleEntry
        ? { role: roleEntry.role, roleSource: roleEntry.source }
        : {}),
    };
  });

  const edges: Edge[] = [];
  for (const row of edgeRows) {
    const source = pathById.get(row.source_file_id);
    const target = pathById.get(row.target_file_id);
    if (source && target) {
      edges.push({
        source,
        target,
        kind: row.kind as EdgeKind,
        specifier: row.specifier,
      });
    }
  }

  const routes: ExtractedRoute[] = [];
  for (const row of routeRows) {
    const filePath = pathById.get(row.file_id);
    if (filePath) {
      routes.push({
        filePath,
        method: row.method,
        path: row.path,
        ...(row.line !== null && row.line !== undefined ? { line: row.line } : {}),
      });
    }
  }

  const defaultCoverage: CoverageReport = {
    filesFound: files.length,
    filesParsed: files.length,
    filesSkipped: 0,
    skippedFiles: [],
    skipReasonsSummary: {},
    imports: {
      total: edges.length,
      internal: edges.length,
      external: 0,
      excluded: 0,
      unresolved: 0,
    },
    reExports: {
      found: 0,
      resolved: 0,
      unresolved: 0,
      gaps: [],
    },
    unresolvedImports: [],
    externalPackages: [],
  };

  return {
    analysis,
    data: {
      repoPath: analysis.projects?.repo_url ?? "",
      files,
      edges,
      coverage: analysis.coverage_report ?? defaultCoverage,
      folders: Array.from(foldersSet).sort(),
      framework:
        roleRows.length === 0 &&
        (!analysis.framework || analysis.framework === "generic")
          ? undefined
          : (analysis.framework ?? undefined),
      routes,
    },
  };
}

/**
 * Returns a map from repository relative file path -> database file UUID for an analysis.
 */
export async function getAnalysisFileIds(
  analysisId: string,
  supabaseClient?: SupabaseClient
): Promise<Map<string, string>> {
  const supabase = supabaseClient ?? (await createServerClient());
  const rows = await fetchAllRange<{ id: string; path: string }>((from, to) =>
    supabase
      .from("files")
      .select("id, path")
      .eq("analysis_id", analysisId)
      .order("path", { ascending: true })
      .range(from, to)
  );

  const map = new Map<string, string>();
  for (const row of rows) {
    map.set(row.path, row.id);
  }
  return map;
}

/**
 * Loads cached explanations for an analysis and pinned model (enforced by RLS).
 */
export async function getCachedAnalysisExplanations(
  analysisId: string,
  model: string,
  supabaseClient?: SupabaseClient
): Promise<CachedExplanationItem[]> {
  const supabase = supabaseClient ?? (await createServerClient());
  const { data, error } = await supabase
    .from("explanations")
    .select("target_type, target_key, content, content_hash, model, updated_at")
    .eq("analysis_id", analysisId)
    .eq("model", model)
    .order("updated_at", { ascending: false })
    .limit(200);

  if (error || !data) {
    return [];
  }

  return (
    data as Array<{
      target_type: string;
      target_key: string;
      content: string;
      content_hash: string;
      model: string;
      updated_at: string;
    }>
  ).map((row) => ({
    targetType: row.target_type === "folder" ? "folder" : "file",
    targetKey: row.target_key,
    content: row.content,
    contentHash: row.content_hash,
    model: row.model,
    updatedAt: row.updated_at,
  }));
}
