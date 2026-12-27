import { NextResponse, after } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { getOrganizationDetails } from "@/lib/auth/org";
import { env } from "@/lib/env";
import { parseGitHubRepoUrl } from "@/lib/pipeline/github";
import { executeAnalysisStages } from "@/lib/pipeline/run";
import { bootstrapAnalysisRun } from "@/lib/pipeline/store";
import { createAdminClient } from "@/lib/supabase/admin";
import { createServerClient } from "@/lib/supabase/server";

interface CreateAnalysisRequestBody {
  repoUrl?: unknown;
  forceRerun?: unknown;
}

export async function POST(request: Request) {
  const { userId, orgId } = await auth();

  if (!userId || !orgId) {
    return NextResponse.json(
      { error: "Authentication and active organization are required." },
      { status: 401 }
    );
  }

  let body: CreateAnalysisRequestBody;
  try {
    body = (await request.json()) as CreateAnalysisRequestBody;
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON request body." },
      { status: 400 }
    );
  }

  if (typeof body.repoUrl !== "string") {
    return NextResponse.json(
      { error: "Please provide a public GitHub repository URL." },
      { status: 400 }
    );
  }

  let parsedRepo;
  try {
    parsedRepo = parseGitHubRepoUrl(body.repoUrl);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Invalid GitHub URL." },
      { status: 400 }
    );
  }

  const forceRerun = body.forceRerun === true;

  try {
    const [serverSupabase, org] = await Promise.all([
      createServerClient(),
      getOrganizationDetails(orgId),
    ]);

    const bootstrap = await bootstrapAnalysisRun(serverSupabase, {
      organizationId: orgId,
      organizationName: org?.name,
      projectName: parsedRepo.repo,
      canonicalUrl: parsedRepo.canonicalUrl,
      forceRerun,
    });

    if (bootstrap.kind === "existing") {
      return NextResponse.json(
        {
          analysisId: bootstrap.analysisId,
          projectId: bootstrap.projectId,
          alreadyExists: true,
          status: bootstrap.status,
          stage: bootstrap.stage,
        },
        { status: 200 }
      );
    }

    // Use admin client in background work if configured so runs exceeding Clerk's
    // short-lived 60s JWT lifetime never fail mid-parse after the HTTP response returns.
    const bgSupabase = env.SUPABASE_SECRET_KEY ? createAdminClient() : serverSupabase;

    after(async () => {
      await executeAnalysisStages({
        supabase: bgSupabase,
        organizationId: orgId,
        projectId: bootstrap.projectId,
        analysisId: bootstrap.analysisId,
        parsedRepo,
      });
    });

    return NextResponse.json(
      {
        analysisId: bootstrap.analysisId,
        projectId: bootstrap.projectId,
        alreadyExists: false,
        status: bootstrap.status,
        stage: bootstrap.stage,
      },
      { status: 201 }
    );
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to start repository analysis.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
