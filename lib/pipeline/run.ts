import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import { DEFAULT_ADAPTERS } from '@/lib/adapters';
import { computeCoveragePercent, parseRepository } from '@/lib/parser';
import type { ParserResult } from '@/lib/parser/types';
import {
  fetchGitHubRepositoryArchive,
  parseGitHubRepoUrl,
  type ParsedGitHubRepo,
} from './github';
import {
  bootstrapAnalysisRun,
  markAnalysisFailed,
  storeParsedAnalysis,
  updateAnalysisStage,
  type PipelineStage,
} from './store';

export interface ExecuteAnalysisStagesInput {
  supabase: SupabaseClient;
  organizationId: string;
  projectId: string;
  analysisId: string;
  parsedRepo: ParsedGitHubRepo;
  onLog?: (stage: PipelineStage, message: string) => void;
}

export interface RunRepositoryPipelineInput {
  supabase: SupabaseClient;
  organizationId: string;
  organizationName?: string;
  repoUrl: string;
  forceRerun?: boolean;
  /** True only when using an admin/secret-key client outside an authenticated request. */
  explicitOrgFilter?: boolean;
  /** Optional local listener for CLI scripts or server logs. */
  onLog?: (stage: PipelineStage, message: string) => void;
}

export interface RunRepositoryPipelineResult {
  analysisId: string;
  projectId: string;
  canonicalUrl: string;
  fullName: string;
  alreadyExists: boolean;
  status: 'completed' | 'failed' | string;
  stage: string;
  branch?: string | null;
  commitHash?: string | null;
  fileCount?: number;
  edgeCount?: number;
  coveragePercent?: number;
  errorMessage?: string;
  failedStage?: PipelineStage;
  parserResult?: ParserResult;
}

/**
 * Executes the four named pipeline stages (fetch -> select -> parse -> store)
 * against an already-initialized analysis row, recording any failure cleanly.
 */
export async function executeAnalysisStages(
  input: ExecuteAnalysisStagesInput
): Promise<RunRepositoryPipelineResult> {
  const { supabase, organizationId, projectId, analysisId, parsedRepo, onLog } = input;
  let currentStage: PipelineStage = 'fetch';
  let tempDir: string | null = null;

  const emitStage = async (
    stage: PipelineStage,
    message: string,
    extra?: { branch?: string; commitHash?: string }
  ) => {
    currentStage = stage;
    onLog?.(stage, message);
    await updateAnalysisStage(supabase, analysisId, stage, message, extra);
  };

  try {
    // Stage 1: fetch
    await emitStage('fetch', `Fetching public archive for ${parsedRepo.fullName}...`);
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cartograph-repo-'));

    const fetched = await fetchGitHubRepositoryArchive(parsedRepo, tempDir);

    await emitStage(
      'fetch',
      `Fetched ${fetched.fullName} (${fetched.branch} @ ${fetched.commitHash.slice(0, 7)}, ${fetched.filesExtracted} files).`,
      {
        branch: fetched.branch,
        commitHash: fetched.commitHash,
      }
    );

    // Stage 2 & 3: select -> parse (via standalone parser + ordered framework adapters)
    const parserResult = await parseRepository(tempDir, {
      adapters: DEFAULT_ADAPTERS,
      onStage: async (parserStage, message) => {
        await emitStage(parserStage, message);
      },
      onSelected: async ({ filesFound, filesParsed, filesSkipped }) => {
        if (filesParsed === 0) {
          throw new Error(
            `No TypeScript or JavaScript source files found in "${fetched.fullName}" (checked ${filesFound} files, skipped ${filesSkipped}).`
          );
        }
        await emitStage(
          'select',
          `Selected ${filesParsed} source modules (${filesSkipped} non-code files skipped).`
        );
      },
    });

    const coveragePercent = computeCoveragePercent(parserResult.coverage);

    // Stage 4: store
    await emitStage(
      'store',
      `Storing ${parserResult.files.length} files and ${parserResult.edges.length} edges...`
    );

    await storeParsedAnalysis(supabase, {
      organizationId,
      analysisId,
      result: parserResult,
      coveragePercent,
    });

    onLog?.(
      'completed',
      `Stored ${parserResult.files.length} files, ${parserResult.edges.length} edges (${coveragePercent.toFixed(1)}% coverage).`
    );

    return {
      analysisId,
      projectId,
      canonicalUrl: parsedRepo.canonicalUrl,
      fullName: fetched.fullName,
      alreadyExists: false,
      status: 'completed',
      stage: 'completed',
      branch: fetched.branch,
      commitHash: fetched.commitHash,
      fileCount: parserResult.files.length,
      edgeCount: parserResult.edges.length,
      coveragePercent,
      parserResult,
    };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    onLog?.('failed', `Failed during "${currentStage}" stage: ${errorMessage}`);
    await markAnalysisFailed(supabase, analysisId, currentStage, errorMessage);

    return {
      analysisId,
      projectId,
      canonicalUrl: parsedRepo.canonicalUrl,
      fullName: parsedRepo.fullName,
      alreadyExists: false,
      status: 'failed',
      stage: 'failed',
      failedStage: currentStage,
      errorMessage,
    };
  } finally {
    if (tempDir) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of temp directory
      }
    }
  }
}

/**
 * Executes the full repository pipeline:
 *   bootstrap -> fetch -> select -> parse -> store
 *
 * - Enforces one analysis per normalized repository URL unless forceRerun=true.
 * - Updates named stages in the database at each transition.
 * - Catches any error at the top level and records both the failing stage and message
 *   so an analysis row is never left stuck mid-parse.
 */
export async function runRepositoryPipeline(
  input: RunRepositoryPipelineInput
): Promise<RunRepositoryPipelineResult> {
  const {
    supabase,
    organizationId,
    organizationName,
    repoUrl,
    forceRerun = false,
    explicitOrgFilter = false,
    onLog,
  } = input;

  const parsedRepo = parseGitHubRepoUrl(repoUrl);

  const bootstrap = await bootstrapAnalysisRun(supabase, {
    organizationId,
    organizationName,
    projectName: parsedRepo.repo,
    canonicalUrl: parsedRepo.canonicalUrl,
    forceRerun,
    explicitOrgFilter,
  });

  if (bootstrap.kind === 'existing') {
    onLog?.(
      (bootstrap.stage as PipelineStage) || 'completed',
      `Repository already analyzed (${bootstrap.analysisId}, status=${bootstrap.status}).`
    );
    return {
      analysisId: bootstrap.analysisId,
      projectId: bootstrap.projectId,
      canonicalUrl: parsedRepo.canonicalUrl,
      fullName: parsedRepo.fullName,
      alreadyExists: true,
      status: bootstrap.status,
      stage: bootstrap.stage,
    };
  }

  return executeAnalysisStages({
    supabase,
    organizationId,
    projectId: bootstrap.projectId,
    analysisId: bootstrap.analysisId,
    parsedRepo,
    onLog,
  });
}
