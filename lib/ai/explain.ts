import type { SupabaseClient } from "@supabase/supabase-js";
import { getCurrentRunTree } from "langsmith/traceable";
import type { FoldedNodeData } from "@/lib/canvas/folding";
import type { Edge, FileNode } from "@/lib/parser/types";
import {
  createTracedOperation,
  getAIClient,
  PINNED_EXPLAIN_MODEL,
  queueRunFeedback,
} from "./client";
import { fetchGitHubFileContent } from "./github-content";
import { computeFolderExplanationHash } from "./hash";
import { evaluateInventedPaths } from "./invented-paths";
import {
  buildFileExplanationMessages,
  buildFolderExplanationMessages,
  normalizeExplanationText,
} from "./prompts";

export interface ExplanationResult {
  targetType: "file" | "folder";
  targetKey: string;
  content: string;
  cached: boolean;
  model: string;
  contentHash: string;
}

interface CachedExplanationRow {
  id: string;
  content: string;
  content_hash: string;
  model: string;
}

async function readCachedExplanation(
  supabase: SupabaseClient,
  params: {
    analysisId: string;
    targetType: "file" | "folder";
    targetKey: string;
    contentHash: string;
    model: string;
  }
): Promise<CachedExplanationRow | null> {
  const { data, error } = await supabase
    .from("explanations")
    .select("id, content, content_hash, model")
    .eq("analysis_id", params.analysisId)
    .eq("target_type", params.targetType)
    .eq("target_key", params.targetKey)
    .eq("content_hash", params.contentHash)
    .eq("model", params.model)
    .maybeSingle();

  if (error || !data) {
    return null;
  }

  return data as CachedExplanationRow;
}

async function writeCachedExplanation(
  supabase: SupabaseClient,
  params: {
    organizationId: string;
    analysisId: string;
    fileId: string | null;
    targetType: "file" | "folder";
    targetKey: string;
    contentHash: string;
    model: string;
    content: string;
  }
): Promise<void> {
  const { error } = await supabase.from("explanations").upsert(
    {
      organization_id: params.organizationId,
      analysis_id: params.analysisId,
      file_id: params.fileId,
      target_type: params.targetType,
      target_key: params.targetKey,
      content_hash: params.contentHash,
      model: params.model,
      content: params.content,
      updated_at: new Date().toISOString(),
    },
    {
      onConflict: "analysis_id,target_type,target_key,content_hash,model",
    }
  );

  if (error) {
    throw new Error(`Failed to persist explanation cache: ${error.message}`);
  }
}

async function haveRolesChangedSinceSnapshot(
  supabase: SupabaseClient,
  analysisId: string,
  expectedRolesByPath: Map<string, string | undefined>
): Promise<boolean> {
  const paths = Array.from(expectedRolesByPath.keys());
  if (paths.length === 0) return false;

  const { data: fileRows, error: fileErr } = await supabase
    .from("files")
    .select("id, path")
    .eq("analysis_id", analysisId)
    .in("path", paths);

  if (fileErr || !fileRows) return true;
  if (fileRows.length !== paths.length) return true;

  const fileIds = (fileRows as Array<{ id: string; path: string }>).map((r) => r.id);
  const pathById = new Map(
    (fileRows as Array<{ id: string; path: string }>).map((r) => [r.id, r.path])
  );

  const { data: roleRows, error: roleErr } = await supabase
    .from("file_roles")
    .select("file_id, role")
    .eq("analysis_id", analysisId)
    .in("file_id", fileIds);

  if (roleErr) return true;

  const currentByPath = new Map<string, string>();
  for (const row of (roleRows ?? []) as Array<{ file_id: string; role: string }>) {
    const p = pathById.get(row.file_id);
    if (p) currentByPath.set(p, row.role);
  }

  for (const [p, expectedRole] of expectedRolesByPath.entries()) {
    if (currentByPath.get(p) !== expectedRole) {
      return true;
    }
  }

  return false;
}

export async function explainFile(params: {
  supabase: SupabaseClient;
  organizationId: string;
  analysisId: string;
  fileId: string | null;
  file: FileNode;
  framework: string;
  dependencies: ReadonlyArray<{ path: string; role?: string }>;
  dependents: ReadonlyArray<{ path: string; role?: string }>;
  repoUrl: string;
  commitHash: string | null;
  branch: string | null;
}): Promise<ExplanationResult> {
  const {
    supabase,
    organizationId,
    analysisId,
    fileId,
    file,
    framework,
    dependencies,
    dependents,
    repoUrl,
    commitHash,
    branch,
  } = params;

  const model = PINNED_EXPLAIN_MODEL;
  const contentHash = file.hash;
  const shownPaths = Array.from(
    new Set([
      file.path,
      ...dependencies.map((d) => d.path),
      ...dependents.map((d) => d.path),
    ])
  ).sort();

  const recordInventedPathScore = (content: string) => {
    const runTree = getCurrentRunTree(true);
    if (!runTree?.id) return;
    const check = evaluateInventedPaths(content, shownPaths);
    queueRunFeedback({
      runId: runTree.id,
      key: "invented_paths",
      score: check.score,
      value: check.passed ? "pass" : "fail",
      comment: check.summary,
    });
  };

  const runTraced = createTracedOperation(
    "explain_file",
    async (traceInput: {
      analysisId: string;
      filePath: string;
      contentHash: string;
      model: string;
      neighbourCount: number;
      shownPaths: string[];
    }): Promise<ExplanationResult> => {
      // Cache read strictly inside the traced call so cache hits show 0 tokens
      const cached = await readCachedExplanation(supabase, {
        analysisId: traceInput.analysisId,
        targetType: "file",
        targetKey: traceInput.filePath,
        contentHash: traceInput.contentHash,
        model: traceInput.model,
      });

      if (cached) {
        recordInventedPathScore(cached.content);
        return {
          targetType: "file",
          targetKey: traceInput.filePath,
          content: cached.content,
          cached: true,
          model: traceInput.model,
          contentHash: traceInput.contentHash,
        };
      }

      const ref = commitHash || branch || "main";
      const fetched = await fetchGitHubFileContent(repoUrl, ref, file.path);

      const messages = buildFileExplanationMessages({
        filePath: file.path,
        framework,
        role: file.role ?? "generic",
        lines: file.lines,
        fanIn: file.fanIn,
        fanOut: file.fanOut,
        dependencies,
        dependents,
        sourceCode: fetched.content,
        truncated: fetched.truncated,
      });

      const completion = await getAIClient().chat.completions.create({
        model,
        messages,
        temperature: 0.2,
        max_tokens: 700,
      });

      const rawContent = completion.choices[0]?.message?.content?.trim() ?? "";
      if (!rawContent) {
        throw new Error("Model returned an empty explanation.");
      }

      const normalized = normalizeExplanationText(rawContent);

      const expectedRoles = new Map<string, string | undefined>([
        [file.path, file.role],
        ...dependencies.map((d) => [d.path, d.role] as const),
        ...dependents.map((d) => [d.path, d.role] as const),
      ]);
      const rolesChanged = await haveRolesChangedSinceSnapshot(
        supabase,
        analysisId,
        expectedRoles
      );

      if (!rolesChanged) {
        await writeCachedExplanation(supabase, {
          organizationId,
          analysisId,
          fileId,
          targetType: "file",
          targetKey: file.path,
          contentHash,
          model,
          content: normalized,
        });
      }

      recordInventedPathScore(normalized);

      return {
        targetType: "file",
        targetKey: file.path,
        content: normalized,
        cached: false,
        model,
        contentHash,
      };
    },
    { targetType: "file", model }
  );

  return runTraced({
    analysisId,
    filePath: file.path,
    contentHash,
    model,
    neighbourCount: dependencies.length + dependents.length,
    shownPaths,
  });
}

export async function explainFolder(params: {
  supabase: SupabaseClient;
  organizationId: string;
  analysisId: string;
  node: FoldedNodeData;
  allEdges: readonly Edge[];
  framework: string;
  repoUrl: string;
  commitHash: string | null;
  branch: string | null;
}): Promise<ExplanationResult> {
  const {
    supabase,
    organizationId,
    analysisId,
    node,
    allEdges,
    framework,
    repoUrl,
    commitHash,
    branch,
  } = params;

  const model = PINNED_EXPLAIN_MODEL;
  const memberPaths = new Set(node.files.map((f) => f.path));

  const incomingEdges = allEdges.filter(
    (e) => memberPaths.has(e.target) && !memberPaths.has(e.source)
  );
  const outgoingEdges = allEdges.filter(
    (e) => memberPaths.has(e.source) && !memberPaths.has(e.target)
  );

  const contentHash = computeFolderExplanationHash(
    node.dir,
    node.files.map((f) => ({ path: f.path, hash: f.hash })),
    incomingEdges.map((e) => e.source),
    outgoingEdges.map((e) => e.target)
  );

  const sortedFiles = [...node.files].sort(
    (a, b) =>
      b.fanIn - a.fanIn ||
      b.fanOut - a.fanOut ||
      a.path.localeCompare(b.path)
  );

  const shownPaths = Array.from(
    new Set([
      node.dir,
      ...sortedFiles.slice(0, 60).map((f) => f.path),
      ...incomingEdges.slice(0, 35).flatMap((e) => [e.source, e.target]),
      ...outgoingEdges.slice(0, 35).flatMap((e) => [e.source, e.target]),
    ])
  ).sort();

  const recordInventedPathScore = (content: string) => {
    const runTree = getCurrentRunTree(true);
    if (!runTree?.id) return;
    const check = evaluateInventedPaths(content, shownPaths);
    queueRunFeedback({
      runId: runTree.id,
      key: "invented_paths",
      score: check.score,
      value: check.passed ? "pass" : "fail",
      comment: check.summary,
    });
  };

  const runTraced = createTracedOperation(
    "explain_folder",
    async (traceInput: {
      analysisId: string;
      dir: string;
      fileCount: number;
      contentHash: string;
      model: string;
      shownPaths: string[];
    }): Promise<ExplanationResult> => {
      // Cache read strictly inside the traced call so cache hits show 0 tokens
      const cached = await readCachedExplanation(supabase, {
        analysisId: traceInput.analysisId,
        targetType: "folder",
        targetKey: traceInput.dir,
        contentHash: traceInput.contentHash,
        model: traceInput.model,
      });

      if (cached) {
        recordInventedPathScore(cached.content);
        return {
          targetType: "folder",
          targetKey: traceInput.dir,
          content: cached.content,
          cached: true,
          model: traceInput.model,
          contentHash: traceInput.contentHash,
        };
      }

      const ref = commitHash || branch || "main";
      const sampleTargets = sortedFiles.slice(0, 3);
      const sampleSources: Array<{ path: string; snippet: string }> = [];

      await Promise.all(
        sampleTargets.map(async (f) => {
          try {
            const fetched = await fetchGitHubFileContent(repoUrl, ref, f.path);
            const snippetLines = fetched.content.split(/\r?\n/).slice(0, 50);
            sampleSources.push({
              path: f.path,
              snippet: snippetLines.join("\n"),
            });
          } catch {
            // Non-fatal if a sample snippet cannot be fetched
          }
        })
      );

      const messages = buildFolderExplanationMessages({
        dir: node.dir,
        label: node.label,
        framework,
        fileCount: node.fileCount,
        fanIn: node.fanIn,
        fanOut: node.fanOut,
        files: sortedFiles.map((f) => ({
          path: f.path,
          role: f.role,
          lines: f.lines,
          fanIn: f.fanIn,
          fanOut: f.fanOut,
        })),
        incomingSources: incomingEdges.map((e) => ({
          source: e.source,
          target: e.target,
        })),
        outgoingTargets: outgoingEdges.map((e) => ({
          source: e.source,
          target: e.target,
        })),
        sampleSources,
      });

      const completion = await getAIClient().chat.completions.create({
        model,
        messages,
        temperature: 0.2,
        max_tokens: 750,
      });

      const rawContent = completion.choices[0]?.message?.content?.trim() ?? "";
      if (!rawContent) {
        throw new Error("Model returned an empty folder explanation.");
      }

      const normalized = normalizeExplanationText(rawContent);

      const expectedFolderRoles = new Map<string, string | undefined>(
        sortedFiles.slice(0, 60).map((f) => [f.path, f.role] as const)
      );
      const rolesChanged = await haveRolesChangedSinceSnapshot(
        supabase,
        analysisId,
        expectedFolderRoles
      );

      if (!rolesChanged) {
        await writeCachedExplanation(supabase, {
          organizationId,
          analysisId,
          fileId: null,
          targetType: "folder",
          targetKey: node.dir,
          contentHash,
          model,
          content: normalized,
        });
      }

      recordInventedPathScore(normalized);

      return {
        targetType: "folder",
        targetKey: node.dir,
        content: normalized,
        cached: false,
        model,
        contentHash,
      };
    },
    { targetType: "folder", model }
  );

  return runTraced({
    analysisId,
    dir: node.dir,
    fileCount: node.fileCount,
    contentHash,
    model,
    shownPaths,
  });
}
