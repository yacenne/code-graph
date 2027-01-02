import { notFound } from "next/navigation";
import { auth } from "@clerk/nextjs/server";
import { ensureUserOrganization, getOrganizationDetails } from "@/lib/auth/org";
import { OrgActivator } from "@/components/auth/org-activator";
import { AnalysisProgress } from "@/components/analyses/analysis-progress";
import { CanvasShell } from "@/components/shell/canvas-shell";
import { deriveCategories } from "@/lib/canvas/categories";
import { foldRepository } from "@/lib/canvas/folding";
import { getTracingStatus, PINNED_EXPLAIN_MODEL } from "@/lib/ai/client";
import { computeFolderExplanationHash } from "@/lib/ai/hash";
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

  const [graph, rawInitialExplanations] = await Promise.all([
    getAnalysisGraphData(id),
    getCachedAnalysisExplanations(id, PINNED_EXPLAIN_MODEL),
  ]);
  if (!graph) {
    notFound();
  }

  // Verify preloaded folder explanations against current folded-folder content hashes
  // so re-analysis invalidates stale folder explanations on reload.
  const folding = foldRepository(graph.data.files, graph.data.edges, 24);
  const folderHashByDir = new Map<string, string>();
  for (const node of folding.nodes) {
    const memberPaths = new Set(node.files.map((f) => f.path));
    const incomingSources = graph.data.edges
      .filter((e) => memberPaths.has(e.target) && !memberPaths.has(e.source))
      .map((e) => e.source);
    const outgoingTargets = graph.data.edges
      .filter((e) => memberPaths.has(e.source) && !memberPaths.has(e.target))
      .map((e) => e.target);
    folderHashByDir.set(
      node.dir,
      computeFolderExplanationHash(
        node.dir,
        node.files.map((f) => ({ path: f.path, hash: f.hash })),
        incomingSources,
        outgoingTargets
      )
    );
  }
  const initialExplanations = rawInitialExplanations.filter((item) => {
    if (item.targetType !== "folder") return true;
    const expected = folderHashByDir.get(item.targetKey);
    return Boolean(expected && expected === item.contentHash);
  });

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
