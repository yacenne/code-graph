import { notFound } from "next/navigation";
import { auth } from "@clerk/nextjs/server";
import { ensureUserOrganization, getOrganizationDetails } from "@/lib/auth/org";
import { OrgActivator } from "@/components/auth/org-activator";
import { AnalysisProgress } from "@/components/analyses/analysis-progress";
import { CanvasShell } from "@/components/shell/canvas-shell";
import { deriveCategories } from "@/lib/canvas/categories";
import { getTracingStatus, PINNED_EXPLAIN_MODEL } from "@/lib/ai/client";
import {
  getAnalysisById,
  getAnalysisGraphData,
  getCachedAnalysisExplanations,
} from "@/lib/supabase/analyses";

interface AnalysisPageProps {
  params: Promise<{ id: string }>;
}

export default async function AnalysisPage({ params }: AnalysisPageProps) {
  const { id } = await params;
  const { userId, orgId, orgRole } = await auth();

  if (userId && !orgId) {
    const targetOrgId = await ensureUserOrganization(userId);
    return <OrgActivator organizationId={targetOrgId} />;
  }

  const [organization, analysis] = await Promise.all([
    orgId ? getOrganizationDetails(orgId) : Promise.resolve(null),
    orgId ? getAnalysisById(id) : Promise.resolve(null),
  ]);

  if (!analysis) {
    notFound();
  }

  if (analysis.status !== "completed") {
    return (
      <AnalysisProgress
        organization={organization}
        orgRole={orgRole}
        initialAnalysis={analysis}
      />
    );
  }

  const [graph, initialExplanations] = await Promise.all([
    getAnalysisGraphData(id),
    getCachedAnalysisExplanations(id, PINNED_EXPLAIN_MODEL),
  ]);
  if (!graph) {
    notFound();
  }

  const repositoryName = graph.analysis.projects?.repo_url
    ? graph.analysis.projects.repo_url.replace("https://github.com/", "")
    : graph.analysis.projects?.name ?? "repository";

  const categories = deriveCategories(graph.data.files, graph.data.framework);
  const tracingStatus = getTracingStatus();

  return (
    <CanvasShell
      data={graph.data}
      categories={categories}
      repositoryName={repositoryName}
      analysis={graph.analysis}
      organization={organization}
      orgRole={orgRole}
      initialExplanations={initialExplanations}
      initialTracingStatus={tracingStatus}
    />
  );
}
