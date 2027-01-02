import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import {
  classifyUnidentifiedFile,
  isUnidentifiedRole,
} from "@/lib/ai/classify";
import { flushTraces, getTracingStatus } from "@/lib/ai/client";
import { foldRepository } from "@/lib/canvas/folding";
import {
  getAnalysisFileIds,
  getAnalysisGraphData,
} from "@/lib/supabase/analyses";
import { createServerClient } from "@/lib/supabase/server";

const DEFAULT_BATCH_LIMIT = 15;
const MAX_BATCH_LIMIT = 25;
const CONCURRENCY = 4;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { userId, orgId } = await auth();
  if (!userId || !orgId) {
    return NextResponse.json(
      { error: "Authentication and active organization are required." },
      { status: 401 }
    );
  }

  const { id: analysisId } = await context.params;

  let requestedPaths: Set<string> | null = null;
  let limit = DEFAULT_BATCH_LIMIT;

  try {
    const raw = await request.text();
    if (raw.trim()) {
      const parsed: unknown = JSON.parse(raw);
      if (!isPlainObject(parsed)) {
        return NextResponse.json(
          { error: "Request body must be a JSON object." },
          { status: 400 }
        );
      }

      if (parsed.paths !== undefined) {
        if (
          !Array.isArray(parsed.paths) ||
          !parsed.paths.every((p) => typeof p === "string")
        ) {
          return NextResponse.json(
            { error: "Expected paths to be an array of strings." },
            { status: 400 }
          );
        }
        requestedPaths = new Set(parsed.paths);
      }

      if (parsed.limit !== undefined) {
        if (typeof parsed.limit !== "number" || !Number.isFinite(parsed.limit)) {
          return NextResponse.json(
            { error: "Expected limit to be a finite number." },
            { status: 400 }
          );
        }
        limit = Math.max(1, Math.min(MAX_BATCH_LIMIT, Math.floor(parsed.limit)));
      }
    }
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  try {
    const supabase = await createServerClient();
    const graph = await getAnalysisGraphData(analysisId, supabase);

    if (!graph) {
      return NextResponse.json({ error: "Analysis not found." }, { status: 404 });
    }

    if (graph.analysis.status !== "completed") {
      return NextResponse.json(
        { error: "Analysis is not completed yet." },
        { status: 409 }
      );
    }

    const repoUrl = graph.analysis.projects?.repo_url;
    if (!repoUrl) {
      return NextResponse.json(
        { error: "Repository URL is missing for this analysis." },
        { status: 400 }
      );
    }

    const unidentified = graph.data.files
      .filter((f) => {
        if (!isUnidentifiedRole(f.role)) return false;
        if (requestedPaths && !requestedPaths.has(f.path)) return false;
        return true;
      })
      .sort(
        (a, b) =>
          b.fanIn + b.fanOut - (a.fanIn + a.fanOut) ||
          a.path.localeCompare(b.path)
      );

    if (unidentified.length === 0) {
      // If caller requested specific paths that were already classified, return their existing roles
      const existingRoles: Record<string, string> = {};
      if (requestedPaths) {
        for (const f of graph.data.files) {
          if (requestedPaths.has(f.path) && f.role) {
            existingRoles[f.path] = f.role;
          }
        }
      }
      return NextResponse.json({
        roles: existingRoles,
        remainingCount: 0,
        tracing: { ...getTracingStatus(), delivered: false },
      });
    }

    const batch = unidentified.slice(0, limit);
    const fileIds = await getAnalysisFileIds(analysisId, supabase);
    const framework = graph.data.framework || "generic";

    const roles: Record<string, string> = {};
    const errors: Array<{ path: string; error: string }> = [];

    for (let i = 0; i < batch.length; i += CONCURRENCY) {
      const slice = batch.slice(i, i + CONCURRENCY);
      const settled = await Promise.allSettled(
        slice.map(async (file) => {
          const fileId = fileIds.get(file.path);
          if (!fileId) {
            throw new Error(`Missing stored file ID for ${file.path}`);
          }
          return classifyUnidentifiedFile({
            supabase,
            organizationId: graph.analysis.organization_id,
            analysisId,
            fileId,
            file,
            edges: graph.data.edges,
            framework,
            repoUrl,
            commitHash: graph.analysis.commit_hash,
            branch: graph.analysis.branch,
          });
        })
      );

      for (let idx = 0; idx < settled.length; idx++) {
        const res = settled[idx];
        const target = slice[idx];
        if (res.status === "fulfilled") {
          roles[res.value.path] = res.value.role;
        } else {
          errors.push({
            path: target.path,
            error:
              res.reason instanceof Error
                ? res.reason.message
                : String(res.reason),
          });
        }
      }
    }

    // Invalidate cached explanations for newly classified files, their direct neighbours, and containing folders
    const assignedPaths = Object.keys(roles);
    if (assignedPaths.length > 0) {
      const affectedFileKeys = new Set<string>(assignedPaths);
      for (const edge of graph.data.edges) {
        if (roles[edge.source]) affectedFileKeys.add(edge.target);
        if (roles[edge.target]) affectedFileKeys.add(edge.source);
      }

      const folding = foldRepository(graph.data.files, graph.data.edges, 24);
      const affectedFolderKeys = new Set<string>();
      for (const p of assignedPaths) {
        const nodeId = folding.fileToNodeId.get(p);
        const node = nodeId ? folding.nodeMap.get(nodeId) : undefined;
        if (node) affectedFolderKeys.add(node.dir);
      }

      await Promise.all([
        supabase
          .from("explanations")
          .delete()
          .eq("analysis_id", analysisId)
          .eq("target_type", "file")
          .in("target_key", Array.from(affectedFileKeys)),
        affectedFolderKeys.size > 0
          ? supabase
              .from("explanations")
              .delete()
              .eq("analysis_id", analysisId)
              .eq("target_type", "folder")
              .in("target_key", Array.from(affectedFolderKeys))
          : Promise.resolve(),
      ]);
    }

    // Count unidentified files that did not receive a successful role assignment (so failed items stay retryable)
    const remainingCount = unidentified.filter((f) => !(f.path in roles)).length;

    const delivered = await flushTraces();
    const tracing = { ...getTracingStatus(), delivered };

    if (Object.keys(roles).length === 0 && errors.length > 0) {
      return NextResponse.json(
        { error: errors[0].error, remainingCount, tracing },
        { status: 500 }
      );
    }

    return NextResponse.json({
      roles,
      remainingCount,
      errors,
      tracing,
    });
  } catch (err) {
    await flushTraces();
    const message =
      err instanceof Error ? err.message : "Failed to classify files.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
