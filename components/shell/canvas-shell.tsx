"use client";

import React, { useState, useMemo, useCallback } from "react";
import { useRouter } from "next/navigation";
import { Header } from "./header";
import { CanvasView } from "@/components/canvas/canvas-view";
import { CoverageBanner } from "@/components/canvas/coverage-banner";
import { RoutesTable } from "@/components/canvas/routes-table";
import { DetailPane } from "./detail-pane";
import type { ParserResult } from "@/lib/parser/types";
import type { FileCategory } from "@/lib/canvas/categories";
import { getFrameworkTaxonomy } from "@/lib/adapters/taxonomy";
import { foldRepository } from "@/lib/canvas/folding";
import type { SelectionState, HoverTarget } from "@/lib/canvas/layout";
import type { OrganizationSummary } from "@/lib/auth/org";
import type { AnalysisItem } from "@/lib/supabase/analyses";

interface CanvasShellProps {
  data: ParserResult;
  categories: FileCategory[];
  repositoryName: string;
  analysis: AnalysisItem;
  organization: OrganizationSummary | null;
  orgRole?: string | null;
}

export function CanvasShell({
  data,
  categories,
  repositoryName,
  analysis,
  organization,
  orgRole,
}: CanvasShellProps) {
  const router = useRouter();
  const totalFiles = data.files.length;
  const totalEdges = data.edges.length;

  // 1. Pure folding computed once over files and edges
  const folding = useMemo(() => {
    return foldRepository(data.files, data.edges, 24);
  }, [data.files, data.edges]);

  // 2. Interaction state lifted for synchronization across canvas and detail pane
  const [openNodeIds, setOpenNodeIds] = useState<Set<string>>(new Set());
  const [selection, setSelection] = useState<SelectionState | null>(null);
  const [hoveredTarget, setHoveredTarget] = useState<HoverTarget | null>(null);
  const [activeTab, setActiveTab] = useState<"structure" | "explanation">("structure");
  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null);
  const [activeCenterView, setActiveCenterView] = useState<"map" | "routes">("map");
  const [isRerunning, setIsRerunning] = useState(false);

  const routes = data.routes ?? [];
  const frameworkTaxonomy = getFrameworkTaxonomy(data.framework);

  const handleRerun = useCallback(async () => {
    const repoUrl = analysis.projects?.repo_url;
    if (!repoUrl || isRerunning) return;

    setIsRerunning(true);
    try {
      const response = await fetch("/api/analyses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoUrl, forceRerun: true }),
      });
      if (response.ok) {
        router.refresh();
      } else {
        setIsRerunning(false);
      }
    } catch {
      setIsRerunning(false);
    }
  }, [analysis.projects?.repo_url, isRerunning, router]);

  const handleCategoryClick = useCallback((categoryId: string) => {
    setSelectedCategoryId((prev) => (prev === categoryId ? null : categoryId));
    setActiveCenterView("map");
  }, []);

  // Clicking a file path in the detail pane selects it and opens its containing panel if needed
  const handleSelectFile = useCallback(
    (filePath: string) => {
      const nodeId = folding.fileToNodeId.get(filePath);
      if (nodeId) {
        setOpenNodeIds((prev) => {
          if (!prev.has(nodeId)) {
            const next = new Set(prev);
            next.add(nodeId);
            return next;
          }
          return prev;
        });
      }
      setSelection({
        type: "file",
        path: filePath,
        nodeId,
      });
    },
    [folding.fileToNodeId]
  );

  const handleOpenFileOnMap = useCallback(
    (filePath: string) => {
      handleSelectFile(filePath);
      setActiveCenterView("map");
    },
    [handleSelectFile]
  );

  const handleSelectNode = useCallback((nodeId: string) => {
    setSelection((prev) => {
      if (prev?.type === "node" && prev.id === nodeId) {
        return null;
      }
      return { type: "node", id: nodeId };
    });
  }, []);

  const handleDeselect = useCallback(() => {
    setSelection(null);
  }, []);

  const handleHoverTargetChange = useCallback((target: HoverTarget | null) => {
    setHoveredTarget(target);
  }, []);

  const handleTabChange = useCallback((tab: "structure" | "explanation") => {
    setActiveTab(tab);
  }, []);

  return (
    <div className="flex h-screen w-screen flex-col bg-background text-foreground overflow-hidden font-sans select-none">
      {/* Shell Header */}
      <Header
        organization={organization}
        orgRole={orgRole}
        repositoryName={repositoryName}
        branch={analysis.branch}
        commitHash={analysis.commit_hash}
        onRerun={analysis.projects?.repo_url ? handleRerun : undefined}
        isRerunning={isRerunning}
      />

      {/* Main Three-Column Workspace */}
      <div className="flex flex-1 overflow-hidden">
        {/* Column 1: Left Rail (File Categories) */}
        <aside
          aria-label="File categories"
          className="w-56 border-r border-surface-border bg-surface flex flex-col shrink-0"
        >
          {/* Header */}
          <div className="flex h-8 items-center justify-between border-b border-surface-border px-3 text-[11px] font-mono uppercase tracking-wider text-muted-text">
            <span>Categories</span>
            {selectedCategoryId ? (
              <button
                type="button"
                onClick={() => setSelectedCategoryId(null)}
                className="text-[10px] text-accent hover:underline lowercase cursor-pointer"
                title="Reset category filter"
              >
                reset
              </button>
            ) : (
              <span className="text-[10px] tabular-nums">
                {categories.length}
              </span>
            )}
          </div>

          {/* Categories List */}
          <div className="flex-1 overflow-y-auto p-2 space-y-1">
            {categories.map((category) => {
              const isCategorySelected = selectedCategoryId === category.id;
              const isOtherCategorySelected = selectedCategoryId !== null && !isCategorySelected;

              return (
                <button
                  type="button"
                  key={category.id}
                  onClick={() => handleCategoryClick(category.id)}
                  className={`w-full flex items-center justify-between px-2 py-1.5 rounded text-xs font-mono transition-all cursor-pointer text-left border ${
                    isCategorySelected
                      ? "bg-accent/15 border-accent text-foreground font-semibold shadow-xs"
                      : isOtherCategorySelected
                      ? "border-transparent opacity-40 hover:opacity-100 hover:bg-surface-subtle text-muted-text"
                      : "border-transparent text-foreground hover:bg-surface-subtle hover:border-surface-border"
                  }`}
                  title={`${category.name}: ${category.count} files (Click to dim other categories)`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className="h-2.5 w-2.5 rounded-xs shrink-0"
                      style={{ backgroundColor: category.color }}
                      aria-hidden="true"
                    />
                    <span className="truncate text-[12px]">{category.name}</span>
                  </div>
                  <span className="text-[11px] text-muted-text tabular-nums ml-2">
                    {category.count}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Left Rail Summary Footer */}
          <div className="border-t border-surface-border p-2 bg-surface-subtle font-mono text-[11px] text-muted-text flex items-center justify-between">
            <span>Total Parsed</span>
            <span className="font-semibold text-foreground tabular-nums">
              {totalFiles} files
            </span>
          </div>
        </aside>

        {/* Column 2: Center Map Canvas */}
        <main
          aria-label="Map canvas"
          className="flex-1 relative bg-background overflow-hidden flex flex-col"
        >
          {/* Canvas Subheader / Status Bar */}
          <div className="flex h-8 items-center justify-between border-b border-surface-border px-3 text-[11px] font-mono uppercase tracking-wider text-muted-text bg-surface/40">
            <div className="flex items-center gap-3">
              <div className="flex items-center rounded border border-surface-border bg-surface-subtle p-0.5 text-[10px]">
                <button
                  type="button"
                  onClick={() => setActiveCenterView("map")}
                  className={`px-2 py-0.5 rounded-xs cursor-pointer transition-colors ${
                    activeCenterView === "map"
                      ? "bg-surface text-foreground font-semibold shadow-2xs"
                      : "text-muted-text hover:text-foreground"
                  }`}
                >
                  Map
                </button>
                <button
                  type="button"
                  onClick={() => setActiveCenterView("routes")}
                  className={`px-2 py-0.5 rounded-xs cursor-pointer transition-colors tabular-nums ${
                    activeCenterView === "routes"
                      ? "bg-surface text-foreground font-semibold shadow-2xs"
                      : "text-muted-text hover:text-foreground"
                  }`}
                >
                  Routes ({routes.length})
                </button>
              </div>
              <span className="text-surface-border">/</span>
              <span className="text-foreground lowercase font-semibold">
                {repositoryName}
              </span>
              <span className="rounded border border-surface-border bg-surface-subtle px-1.5 py-0.5 text-[9px] text-foreground normal-case">
                {frameworkTaxonomy.displayName}
              </span>
            </div>
            <div className="flex items-center gap-3 text-[10px] tabular-nums">
              <span>{totalFiles} files</span>
              <span className="text-surface-border">•</span>
              <span>{totalEdges} edges</span>
              <span className="text-surface-border">•</span>
              <span>{data.folders.length} folders</span>
              <span className="text-surface-border">•</span>
              <span>{Number(analysis.coverage_percent).toFixed(1)}% coverage</span>
            </div>
          </div>

          {/* Partial Graph Coverage Banner */}
          <CoverageBanner
            coveragePercent={Number(analysis.coverage_percent)}
            coverage={data.coverage}
          />

          {/* Center Viewport: Map or Extracted Routes Table */}
          <div className="flex-1 relative overflow-hidden flex flex-col">
            {activeCenterView === "routes" ? (
              <RoutesTable
                routes={routes}
                frameworkDisplayName={frameworkTaxonomy.displayName}
                selectedFilePath={
                  selection?.type === "file" ? selection.path ?? null : null
                }
                repoUrl={analysis.projects?.repo_url ?? null}
                gitRef={analysis.commit_hash ?? analysis.branch ?? null}
                onSelectFile={handleSelectFile}
                onOpenOnMap={handleOpenFileOnMap}
              />
            ) : (
              <CanvasView
                data={data}
                folding={folding}
                selection={selection}
                onSelectionChange={setSelection}
                openNodeIds={openNodeIds}
                onOpenNodeIdsChange={setOpenNodeIds}
                hoveredTarget={hoveredTarget}
                onHoverTargetChange={handleHoverTargetChange}
                selectedCategoryId={selectedCategoryId}
                onSelectFile={handleSelectFile}
                onSelectNode={handleSelectNode}
              />
            )}
          </div>
        </main>

        {/* Column 3: Right Detail Pane */}
        <DetailPane
          data={data}
          folding={folding}
          repositoryName={repositoryName}
          selection={selection}
          onSelectFile={handleSelectFile}
          onSelectNode={handleSelectNode}
          onDeselect={handleDeselect}
          onOpenRoutes={() => setActiveCenterView("routes")}
          hoveredTarget={hoveredTarget}
          onHoverTargetChange={handleHoverTargetChange}
          activeTab={activeTab}
          onTabChange={handleTabChange}
        />
      </div>
    </div>
  );
}
