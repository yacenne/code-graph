import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import {
  classifyUnidentifiedFile,
  isUnidentifiedRole,
} from "@/lib/ai/classify";
import { flushTraces, getTracingStatus } from "@/lib/ai/client";
import {
  getAnalysisFileIds,
  getAnalysisGraphData,
} from "@/lib/supabase/analyses";
import { createServerClient } from "@/lib/supabase/server";

interface ClassifyRequestBody {
  paths?: unknown;
  limit?: unknown;
}

const DEFAULT_BATCH_LIMIT = 15;
const MAX_BATCH_LIMIT = 25;
const CONCURRENCY = 4;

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

  let body: ClassifyRequestBody = {};
  try {
    const raw = await request.text();
    if (raw.trim()) {
      body = JSON.parse(raw) as ClassifyRequestBody;
    }
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const requestedPaths = Array.isArray(body.paths)
    ? new Set(body.paths.filter((p): p is string => typeof p === "string"))
    : null;

  const limit =
    typeof body.limit === "number" && Number.isFinite(body.limit)
      ? Math.max(1, Math.min(MAX_BATCH_LIMIT, Math.floor(body.limit)))
      : DEFAULT_BATCH_LIMIT;

  try {
    const supabase = await createServerClient();
    const graph = await getAnalysisGraphData(analysisId, supabase);

    if (!graph) {
      return NextResponse.json({ error: "Analysis not found." }, { status: 404 });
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
      return NextResponse.json({
        roles: {},
        remainingCount: 0,
        tracing: getTracingStatus(),
      });
    }

    const batch = unidentified.slice(0, limit);
    const remainingCount = Math.max(0, unidentified.length - batch.length);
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

    await flushTraces();

    if (Object.keys(roles).length === 0 && errors.length > 0) {
      return NextResponse.json(
        { error: errors[0].error, tracing: getTracingStatus() },
        { status: 500 }
      );
    }

    return NextResponse.json({
      roles,
      remainingCount,
      errors,
      tracing: getTracingStatus(),
    });
  } catch (err) {
    await flushTraces();
    const message =
      err instanceof Error ? err.message : "Failed to classify files.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
