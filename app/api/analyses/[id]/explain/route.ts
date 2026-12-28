import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { flushTraces, getTracingStatus } from "@/lib/ai/client";
import { explainFile, explainFolder } from "@/lib/ai/explain";
import { checkAnalysisStaleness } from "@/lib/ai/github-content";
import { foldRepository } from "@/lib/canvas/folding";
import {
  getAnalysisFileIds,
  getAnalysisGraphData,
} from "@/lib/supabase/analyses";
import { createServerClient } from "@/lib/supabase/server";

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

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  if (
    !isPlainObject(body) ||
    (body.targetType !== "file" && body.targetType !== "folder") ||
    typeof body.targetKey !== "string" ||
    body.targetKey.trim() === ""
  ) {
    return NextResponse.json(
      { error: "Expected targetType ('file' | 'folder') and targetKey." },
      { status: 400 }
    );
  }

  const targetType = body.targetType;
  // Preserve exact targetKey characters (including leading/trailing spaces if present)
  const targetKey = body.targetKey;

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

    const framework = graph.data.framework || "generic";
    const fileMap = new Map(graph.data.files.map((f) => [f.path, f]));

    if (targetType === "file") {
      const targetFile = fileMap.get(targetKey);
      if (!targetFile) {
        return NextResponse.json(
          { error: `File "${targetKey}" not found in analysis.` },
          { status: 404 }
        );
      }

      const fileIds = await getAnalysisFileIds(analysisId, supabase);
      const fileId = fileIds.get(targetFile.path) ?? null;

      const dependencies = Array.from(
        new Set(
          graph.data.edges
            .filter((e) => e.source === targetFile.path)
            .map((e) => e.target)
        )
      )
        .sort()
        .map((depPath) => ({
          path: depPath,
          role: fileMap.get(depPath)?.role,
        }));

      const dependents = Array.from(
        new Set(
          graph.data.edges
            .filter((e) => e.target === targetFile.path)
            .map((e) => e.source)
        )
      )
        .sort()
        .map((depPath) => ({
          path: depPath,
          role: fileMap.get(depPath)?.role,
        }));

      const [explanation, staleness] = await Promise.all([
        explainFile({
          supabase,
          organizationId: graph.analysis.organization_id,
          analysisId,
          fileId,
          file: targetFile,
          framework,
          dependencies,
          dependents,
          repoUrl,
          commitHash: graph.analysis.commit_hash,
          branch: graph.analysis.branch,
        }),
        checkAnalysisStaleness({
          repoUrl,
          branch: graph.analysis.branch,
          analyzedCommit: graph.analysis.commit_hash,
          targetType: "file",
          targetKey: targetFile.path,
          expectedFileHash: targetFile.hash,
        }),
      ]);

      const delivered = await flushTraces();

      return NextResponse.json({
        ...explanation,
        staleness,
        tracing: { ...getTracingStatus(), delivered },
      });
    }

    // Folder explanation
    const folding = foldRepository(graph.data.files, graph.data.edges, 24);
    const folderNode = folding.nodeMap.get(targetKey);
    if (!folderNode) {
      return NextResponse.json(
        { error: `Folded folder "${targetKey}" not found in analysis.` },
        { status: 404 }
      );
    }

    const [explanation, staleness] = await Promise.all([
      explainFolder({
        supabase,
        organizationId: graph.analysis.organization_id,
        analysisId,
        node: folderNode,
        allEdges: graph.data.edges,
        framework,
        repoUrl,
        commitHash: graph.analysis.commit_hash,
        branch: graph.analysis.branch,
      }),
      checkAnalysisStaleness({
        repoUrl,
        branch: graph.analysis.branch,
        analyzedCommit: graph.analysis.commit_hash,
        targetType: "folder",
        targetKey: folderNode.dir,
      }),
    ]);

    const delivered = await flushTraces();

    return NextResponse.json({
      ...explanation,
      staleness,
      tracing: { ...getTracingStatus(), delivered },
    });
  } catch (err) {
    await flushTraces();
    const message =
      err instanceof Error ? err.message : "Failed to generate explanation.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
