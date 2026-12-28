import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { checkAnalysisStaleness } from "@/lib/ai/github-content";
import { getAnalysisById } from "@/lib/supabase/analyses";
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
    body.targetKey.trim() === "" ||
    (body.expectedFileHash !== undefined &&
      typeof body.expectedFileHash !== "string")
  ) {
    return NextResponse.json(
      { error: "Expected targetType and targetKey." },
      { status: 400 }
    );
  }

  const supabase = await createServerClient();
  const analysis = await getAnalysisById(analysisId, supabase);
  if (!analysis) {
    return NextResponse.json({ error: "Analysis not found." }, { status: 404 });
  }

  const staleness = await checkAnalysisStaleness({
    repoUrl: analysis.projects?.repo_url,
    branch: analysis.branch,
    analyzedCommit: analysis.commit_hash,
    targetType: body.targetType,
    // Preserve exact targetKey characters
    targetKey: body.targetKey,
    expectedFileHash:
      typeof body.expectedFileHash === "string"
        ? body.expectedFileHash
        : undefined,
  });

  return NextResponse.json({ staleness });
}
