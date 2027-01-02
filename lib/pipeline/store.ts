import type { SupabaseClient } from '@supabase/supabase-js';
import type { CoverageReport, ParserResult } from '@/lib/parser/types';

export type PipelineStage =
  | 'pending'
  | 'fetch'
  | 'select'
  | 'parse'
  | 'store'
  | 'completed'
  | 'failed';

export interface AnalysisBootstrapResult {
  kind: 'existing' | 'started';
  projectId: string;
  analysisId: string;
  status: string;
  stage: string;
}

export interface BootstrapOptions {
  organizationId: string;
  organizationName?: string;
  projectName: string;
  canonicalUrl: string;
  forceRerun?: boolean;
  /**
   * Only set when using a service-role/admin client outside a Clerk request context,
   * where Postgres RLS is bypassed and organization scoping must be passed explicitly.
   */
  explicitOrgFilter?: boolean;
}

const INSERT_BATCH_SIZE = 500;

/**
 * Ensures the organization row exists, enforces one project + one analysis per
 * repository URL within the organization, and initializes or returns the analysis row.
 */
export async function bootstrapAnalysisRun(
  supabase: SupabaseClient,
  options: BootstrapOptions
): Promise<AnalysisBootstrapResult> {
  const {
    organizationId,
    organizationName,
    projectName,
    canonicalUrl,
    forceRerun = false,
    explicitOrgFilter = false,
  } = options;

  // Ensure parent organization row exists before inserting project
  const { error: orgError } = await supabase.from('organizations').upsert(
    {
      id: organizationId,
      name: organizationName?.trim() || 'Team Workspace',
    },
    { onConflict: 'id' }
  );

  if (orgError) {
    throw new Error(`Failed to ensure organization record: ${orgError.message}`);
  }

  // Look up existing project by canonical repo_url (RLS isolates org when using user token)
  let projectQuery = supabase
    .from('projects')
    .select('id, organization_id, name, repo_url')
    .eq('repo_url', canonicalUrl);

  if (explicitOrgFilter) {
    projectQuery = projectQuery.eq('organization_id', organizationId);
  }

  const { data: existingProject, error: projectLookupError } =
    await projectQuery.maybeSingle();

  if (projectLookupError) {
    throw new Error(`Failed to look up project: ${projectLookupError.message}`);
  }

  let projectId: string;

  if (existingProject) {
    projectId = existingProject.id;
  } else {
    const { data: createdProject, error: createProjectError } = await supabase
      .from('projects')
      .insert({
        organization_id: organizationId,
        name: projectName,
        repo_url: canonicalUrl,
      })
      .select('id')
      .single();

    if (createProjectError || !createdProject) {
      throw new Error(
        `Failed to create project record: ${createProjectError?.message ?? 'unknown error'}`
      );
    }

    projectId = createdProject.id;
  }

  // Check if an analysis already exists for this project
  const { data: existingAnalysis, error: analysisLookupError } = await supabase
    .from('analyses')
    .select('id, status, stage')
    .eq('project_id', projectId)
    .maybeSingle();

  if (analysisLookupError) {
    throw new Error(`Failed to look up existing analysis: ${analysisLookupError.message}`);
  }

  if (existingAnalysis && !forceRerun) {
    return {
      kind: 'existing',
      projectId,
      analysisId: existingAnalysis.id,
      status: existingAnalysis.status,
      stage: existingAnalysis.stage ?? existingAnalysis.status,
    };
  }

  const nowIso = new Date().toISOString();

  if (existingAnalysis && forceRerun) {
    const { error: resetError } = await supabase
      .from('analyses')
      .update({
        status: 'analyzing',
        stage: 'fetch',
        stage_message: 'Fetching repository metadata and archive...',
        failed_stage: null,
        error_message: null,
        commit_hash: null,
        branch: null,
        framework: 'generic',
        file_count: 0,
        edge_count: 0,
        coverage_percent: 0,
        coverage_report: null,
        updated_at: nowIso,
      })
      .eq('id', existingAnalysis.id);

    if (resetError) {
      throw new Error(`Failed to reset existing analysis for re-run: ${resetError.message}`);
    }

    return {
      kind: 'started',
      projectId,
      analysisId: existingAnalysis.id,
      status: 'analyzing',
      stage: 'fetch',
    };
  }

  const { data: createdAnalysis, error: createAnalysisError } = await supabase
    .from('analyses')
    .insert({
      organization_id: organizationId,
      project_id: projectId,
      status: 'analyzing',
      stage: 'fetch',
      stage_message: 'Fetching repository metadata and archive...',
      file_count: 0,
      edge_count: 0,
      coverage_percent: 0,
      created_at: nowIso,
      updated_at: nowIso,
    })
    .select('id')
    .single();

  if (createAnalysisError || !createdAnalysis) {
    throw new Error(
      `Failed to initialize analysis record: ${createAnalysisError?.message ?? 'unknown error'}`
    );
  }

  return {
    kind: 'started',
    projectId,
    analysisId: createdAnalysis.id,
    status: 'analyzing',
    stage: 'fetch',
  };
}

/**
 * Updates the current stage and message on an analysis row (triggers Realtime broadcast).
 */
export async function updateAnalysisStage(
  supabase: SupabaseClient,
  analysisId: string,
  stage: PipelineStage,
  stageMessage: string,
  extra?: { branch?: string; commitHash?: string }
): Promise<void> {
  const payload: Record<string, unknown> = {
    stage,
    stage_message: stageMessage,
    updated_at: new Date().toISOString(),
  };

  if (extra?.branch !== undefined) {
    payload.branch = extra.branch;
  }
  if (extra?.commitHash !== undefined) {
    payload.commit_hash = extra.commitHash;
  }

  const { error } = await supabase
    .from('analyses')
    .update(payload)
    .eq('id', analysisId);

  if (error) {
    throw new Error(`Failed to update analysis stage (${stage}): ${error.message}`);
  }
}

/**
 * Records a terminal failure with both the failing stage and the human-readable reason.
 */
export async function markAnalysisFailed(
  supabase: SupabaseClient,
  analysisId: string,
  failedStage: PipelineStage,
  errorMessage: string
): Promise<void> {
  const trimmed = errorMessage.trim() || 'Analysis failed due to an unexpected error.';

  const { error } = await supabase
    .from('analyses')
    .update({
      status: 'failed',
      stage: 'failed',
      failed_stage: failedStage,
      stage_message: trimmed,
      error_message: trimmed,
      updated_at: new Date().toISOString(),
    })
    .eq('id', analysisId);

  if (error) {
    console.error('[Cartograph] Failed to persist failure state for analysis', analysisId, error);
  }
}

/**
 * Persists parsed files, edges, and coverage report for an analysis in batches,
 * then marks the analysis completed.
 */
export async function storeParsedAnalysis(
  supabase: SupabaseClient,
  params: {
    organizationId: string;
    analysisId: string;
    result: ParserResult;
    coveragePercent: number;
  }
): Promise<void> {
  const { organizationId, analysisId, result, coveragePercent } = params;

  // Clear any stale files/edges from an earlier run (edges cascade from files)
  const { error: deleteFilesError } = await supabase
    .from('files')
    .delete()
    .eq('analysis_id', analysisId);

  if (deleteFilesError) {
    throw new Error(`Failed to clear previous files: ${deleteFilesError.message}`);
  }

  // Insert files in batches and map path -> database UUID
  const fileIdByPath = new Map<string, string>();

  for (let i = 0; i < result.files.length; i += INSERT_BATCH_SIZE) {
    const chunk = result.files.slice(i, i + INSERT_BATCH_SIZE).map((f) => ({
      organization_id: organizationId,
      analysis_id: analysisId,
      path: f.path,
      folder: f.folder,
      extension: f.extension,
      lines: f.lines,
      hash: f.hash,
      fan_in: f.fanIn,
      fan_out: f.fanOut,
    }));

    const { data: insertedFiles, error: filesError } = await supabase
      .from('files')
      .insert(chunk)
      .select('id, path');

    if (filesError || !insertedFiles) {
      throw new Error(
        `Failed to store parsed files batch: ${filesError?.message ?? 'no rows returned'}`
      );
    }

    for (const row of insertedFiles as Array<{ id: string; path: string }>) {
      fileIdByPath.set(row.path, row.id);
    }
  }

  // Build edges payload resolving both endpoints to stored file UUIDs
  const edgeRows: Array<{
    organization_id: string;
    analysis_id: string;
    source_file_id: string;
    target_file_id: string;
    kind: string;
    specifier: string;
  }> = [];

  for (const edge of result.edges) {
    const sourceFileId = fileIdByPath.get(edge.source);
    const targetFileId = fileIdByPath.get(edge.target);

    if (!sourceFileId || !targetFileId) {
      throw new Error(
        `Integrity failure storing edge ${edge.source} -> ${edge.target}: missing stored file ID.`
      );
    }

    edgeRows.push({
      organization_id: organizationId,
      analysis_id: analysisId,
      source_file_id: sourceFileId,
      target_file_id: targetFileId,
      kind: edge.kind,
      specifier: edge.specifier,
    });
  }

  for (let i = 0; i < edgeRows.length; i += INSERT_BATCH_SIZE) {
    const chunk = edgeRows.slice(i, i + INSERT_BATCH_SIZE);
    const { error: edgesError } = await supabase.from('edges').insert(chunk);

    if (edgesError) {
      throw new Error(`Failed to store parsed edges batch: ${edgesError.message}`);
    }
  }

  // Insert file role assignments in batches
  const roleRows: Array<{
    organization_id: string;
    analysis_id: string;
    file_id: string;
    role: string;
  }> = [];

  for (const file of result.files) {
    if (!file.role) continue;
    const fileId = fileIdByPath.get(file.path);
    if (fileId) {
      roleRows.push({
        organization_id: organizationId,
        analysis_id: analysisId,
        file_id: fileId,
        role: file.role,
      });
    }
  }

  for (let i = 0; i < roleRows.length; i += INSERT_BATCH_SIZE) {
    const chunk = roleRows.slice(i, i + INSERT_BATCH_SIZE);
    const { error: rolesError } = await supabase.from('file_roles').insert(chunk);

    if (rolesError) {
      throw new Error(`Failed to store file roles batch: ${rolesError.message}`);
    }
  }

  // Insert extracted routes in batches
  const routeRows: Array<{
    organization_id: string;
    analysis_id: string;
    file_id: string;
    method: string;
    path: string;
    line: number | null;
  }> = [];
  const seenRouteKeys = new Set<string>();

  for (const route of result.routes ?? []) {
    const fileId = fileIdByPath.get(route.filePath);
    if (!fileId) continue;

    const dedupeKey = `${fileId}::${route.method}::${route.path}`;
    if (seenRouteKeys.has(dedupeKey)) continue;
    seenRouteKeys.add(dedupeKey);

    routeRows.push({
      organization_id: organizationId,
      analysis_id: analysisId,
      file_id: fileId,
      method: route.method,
      path: route.path,
      line: route.line ?? null,
    });
  }

  for (let i = 0; i < routeRows.length; i += INSERT_BATCH_SIZE) {
    const chunk = routeRows.slice(i, i + INSERT_BATCH_SIZE);
    const { error: routesError } = await supabase.from('routes').insert(chunk);

    if (routesError) {
      throw new Error(`Failed to store extracted routes batch: ${routesError.message}`);
    }
  }

  const coveragePayload: CoverageReport = result.coverage;

  const { error: completeError } = await supabase
    .from('analyses')
    .update({
      status: 'completed',
      stage: 'completed',
      stage_message: `Completed: ${result.files.length} files, ${result.edges.length} edges (${coveragePercent.toFixed(1)}% coverage).`,
      failed_stage: null,
      error_message: null,
      framework: result.framework ?? 'generic',
      file_count: result.files.length,
      edge_count: result.edges.length,
      coverage_percent: coveragePercent,
      coverage_report: coveragePayload,
      updated_at: new Date().toISOString(),
    })
    .eq('id', analysisId);

  if (completeError) {
    throw new Error(`Failed to finalize completed analysis: ${completeError.message}`);
  }
}
