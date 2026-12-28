import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { checkAnalysisStaleness } from "@/lib/ai/github-content";
import { getAnalysisById } from "@/lib/supabase/analyses";
import { createServerClient } from "@/lib/supabase/server";

interface StalenessRequestBody {
  targetType?: unknown;
  targetKey?: unknown;
  expectedFileHash?: unknown;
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

  let body: StalenessRequestBody;
  try {
    body = (await request.json()) as StalenessRequestBody;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  if (
    (body.targetType !== "file" && body.targetType !== "folder") ||
    typeof body.targetKey !== "string" ||
    body.targetKey.trim() === ""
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
    targetKey: body.targetKey.trim(),
    expectedFileHash:
      typeof body.expectedFileHash === "string"
        ? body.expectedFileHash
        : undefined,
  });

  return NextResponse.json({ staleness });
}
