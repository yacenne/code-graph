"use client";

import React, { useState, useMemo, useCallback, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { Header } from "./header";
import { CanvasView } from "@/components/canvas/canvas-view";
import { CoverageBanner } from "@/components/canvas/coverage-banner";
import { RoutesTable } from "@/components/canvas/routes-table";
import {
  DetailPane,
  type ClientExplanationEntry,
  type TracingStatusInfo,
} from "./detail-pane";
import type { ParserResult } from "@/lib/parser/types";
import type { FileCategory } from "@/lib/canvas/categories";
import { deriveCategories } from "@/lib/canvas/categories";
import { getFrameworkTaxonomy } from "@/lib/adapters/taxonomy";
import { foldRepository } from "@/lib/canvas/folding";
import type { SelectionState, HoverTarget } from "@/lib/canvas/layout";
import type { OrganizationSummary } from "@/lib/auth/org";
import type {
  AnalysisItem,
  CachedExplanationItem,
} from "@/lib/supabase/analyses";
import type { StalenessResult } from "@/lib/ai/github-content";

interface CanvasShellProps {
  data: ParserResult;
  categories: FileCategory[];
  repositoryName: string;
  analysis: AnalysisItem;
  organization: OrganizationSummary | null;
  orgRole?: string | null;
  initialExplanations?: CachedExplanationItem[];
  initialTracingStatus?: TracingStatusInfo;
}

function isUnidentifiedFileRole(role?: string | null): boolean {
  return !role || role === "generic" || role === "core";
}

export function CanvasShell({
  data,
  repositoryName,
  analysis,
  organization,
  orgRole,
  initialExplanations = [],
  initialTracingStatus = { configured: false, project: "cartograph" },
}: CanvasShellProps) {
  const router = useRouter();
  const [aiRoles, setAiRoles] = useState<Record<string, string>>({});

  const filesState = useMemo(() => {
    const entries = Object.keys(aiRoles);
    if (entries.length === 0) return data.files;
    return data.files.map((f) => {
      const assigned = aiRoles[f.path];
      return assigned ? { ...f, role: assigned, roleSource: "ai" as const } : f;
    });
  }, [data.files, aiRoles]);

  const effectiveData = useMemo<ParserResult>(
    () => ({ ...data, files: filesState }),
    [data, filesState]
  );
  const effectiveCategories = useMemo(
    () => deriveCategories(filesState, data.framework),
    [filesState, data.framework]
  );

  const totalFiles = filesState.length;
  const totalEdges = data.edges.length;

  // 1. Pure folding computed over files and edges
  const folding = useMemo(() => {
    return foldRepository(filesState, data.edges, 24);
  }, [filesState, data.edges]);

  // 2. Interaction state lifted for synchronization across canvas and detail pane
  const [openNodeIds, setOpenNodeIds] = useState<Set<string>>(new Set());
  const [selection, setSelection] = useState<SelectionState | null>(null);
  const [hoveredTarget, setHoveredTarget] = useState<HoverTarget | null>(null);
  const [activeTab, setActiveTab] = useState<"structure" | "explanation">("structure");
  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null);
  const [activeCenterView, setActiveCenterView] = useState<"map" | "routes">("map");
  const [isRerunning, setIsRerunning] = useState(false);
  const [focusRequest, setFocusRequest] = useState<{ nodeId: string; seq: number } | null>(null);

  // 3. Cached explanations & tracing/classification state
  const [explanations, setExplanations] = useState<Record<string, ClientExplanationEntry>>(() => {
    const fileHashByPath = new Map(data.files.map((f) => [f.path, f.hash]));
    const initial: Record<string, ClientExplanationEntry> = {};
    for (const item of initialExplanations) {
      const key = `${item.targetType}:${item.targetKey}`;
      if (item.targetType === "file") {
        const expectedHash = fileHashByPath.get(item.targetKey);
        if (!expectedHash || expectedHash !== item.contentHash) continue;
      }
      initial[key] = {
        targetType: item.targetType,
        targetKey: item.targetKey,
        content: item.content,
        cached: true,
        model: item.model,
        contentHash: item.contentHash,
      };
    }
    return initial;
  });
  const [explainingKeys, setExplainingKeys] = useState<Record<string, boolean>>({});
  const [explainErrors, setExplainErrors] = useState<Record<string, string>>({});
  const [tracingStatus, setTracingStatus] = useState<TracingStatusInfo>(initialTracingStatus);
  const [isClassifyingRoles, setIsClassifyingRoles] = useState(false);
  const stalenessCheckedKeysRef = useRef<Set<string>>(new Set());
  const stalenessInFlightKeysRef = useRef<Set<string>>(new Set());
  const explainRequestSeqRef = useRef<Record<string, number>>({});
  const activeAnalysisIdRef = useRef<string>(analysis.id);
  const classifyInFlightPathsRef = useRef<Set<string>>(new Set());
  const classifyActiveCountRef = useRef(0);
  const classifiedBatchTriggeredRef = useRef<string | null>(null);

  useEffect(() => {
    activeAnalysisIdRef.current = analysis.id;
  }, [analysis.id]);

  const routes = data.routes ?? [];
  const frameworkTaxonomy = getFrameworkTaxonomy(data.framework);

  const applyAssignedRoles = useCallback((assigned: Record<string, string>) => {
    const entries = Object.entries(assigned);
    if (entries.length === 0) return;
    setAiRoles((prev) => ({ ...prev, ...assigned }));
  }, []);

  // Classify adapter-unidentified files once per analysis in the background
  useEffect(() => {
    if (classifiedBatchTriggeredRef.current === analysis.id) return;
    const hasUnidentified = data.files.some((f) => isUnidentifiedFileRole(f.role));
    if (!hasUnidentified) return;

    classifiedBatchTriggeredRef.current = analysis.id;
    const runAnalysisId = analysis.id;
    let cancelled = false;

    const runBatch = async () => {
      classifyActiveCountRef.current += 1;
      setIsClassifyingRoles(true);
      try {
        for (let round = 0; round < 2; round++) {
          const res = await fetch(`/api/analyses/${runAnalysisId}/classify`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ limit: 15 }),
          });
          if (!res.ok || cancelled || activeAnalysisIdRef.current !== runAnalysisId) {
            break;
          }
          const payload = (await res.json()) as {
            roles?: Record<string, string>;
            remainingCount?: number;
            tracing?: TracingStatusInfo;
          };
          if (activeAnalysisIdRef.current !== runAnalysisId) break;
          if (payload.tracing) setTracingStatus(payload.tracing);
          if (payload.roles) applyAssignedRoles(payload.roles);
          if (!payload.remainingCount || payload.remainingCount <= 0) break;
        }
      } catch {
        // Non-fatal if background role classification fails
      } finally {
        classifyActiveCountRef.current = Math.max(0, classifyActiveCountRef.current - 1);
        if (!cancelled && classifyActiveCountRef.current === 0) {
          setIsClassifyingRoles(false);
        }
      }
    };

    void runBatch();
    return () => {
      cancelled = true;
    };
  }, [analysis.id, data.files, applyAssignedRoles]);

  // If the user selects an unidentified file not yet classified, classify it immediately.
  // Keep in-flight results when the user switches selection within the same analysis.
  useEffect(() => {
    if (selection?.type !== "file" || !selection.path) return;
    const targetFile = filesState.find((f) => f.path === selection.path);
    if (!targetFile || !isUnidentifiedFileRole(targetFile.role)) return;
    if (classifyInFlightPathsRef.current.has(targetFile.path)) return;

    const runAnalysisId = analysis.id;
    const targetPath = targetFile.path;
    classifyInFlightPathsRef.current.add(targetPath);

    const classifySingle = async () => {
      classifyActiveCountRef.current += 1;
      setIsClassifyingRoles(true);
      try {
        const res = await fetch(`/api/analyses/${runAnalysisId}/classify`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ paths: [targetPath], limit: 1 }),
        });
        if (!res.ok || activeAnalysisIdRef.current !== runAnalysisId) return;
        const payload = (await res.json()) as {
          roles?: Record<string, string>;
          tracing?: TracingStatusInfo;
        };
        if (activeAnalysisIdRef.current !== runAnalysisId) return;
        if (payload.tracing) setTracingStatus(payload.tracing);
        if (payload.roles) applyAssignedRoles(payload.roles);
      } catch {
        // Non-fatal
      } finally {
        classifyInFlightPathsRef.current.delete(targetPath);
        classifyActiveCountRef.current = Math.max(0, classifyActiveCountRef.current - 1);
        if (
          activeAnalysisIdRef.current === runAnalysisId &&
          classifyActiveCountRef.current === 0
        ) {
          setIsClassifyingRoles(false);
        }
      }
    };

    void classifySingle();
  }, [analysis.id, selection, filesState, applyAssignedRoles]);

  // Check staleness once when viewing an already-cached explanation
  useEffect(() => {
    if (!selection) return;
    const targetType =
      selection.type === "file"
        ? "file"
        : selection.type === "node"
        ? "folder"
        : null;
    const targetKey =
      selection.type === "file" ? selection.path : selection.id;
    if (!targetType || !targetKey) return;

    const cacheKey = `${targetType}:${targetKey}`;
    const existing = explanations[cacheKey];
    if (
      !existing ||
      existing.staleness ||
      stalenessCheckedKeysRef.current.has(cacheKey) ||
      stalenessInFlightKeysRef.current.has(cacheKey)
    ) {
      return;
    }

    const runAnalysisId = analysis.id;
    stalenessInFlightKeysRef.current.add(cacheKey);
    let cancelled = false;

    const checkStale = async () => {
      try {
        const expectedFileHash =
          targetType === "file"
            ? filesState.find((f) => f.path === targetKey)?.hash
            : undefined;
        const res = await fetch(`/api/analyses/${runAnalysisId}/staleness`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ targetType, targetKey, expectedFileHash }),
        });
        if (!res.ok || cancelled || activeAnalysisIdRef.current !== runAnalysisId) {
          return;
        }
        const payload = (await res.json()) as { staleness?: StalenessResult };
        if (
          payload.staleness &&
          !cancelled &&
          activeAnalysisIdRef.current === runAnalysisId
        ) {
          stalenessCheckedKeysRef.current.add(cacheKey);
          setExplanations((prev) => {
            const cur = prev[cacheKey];
            if (!cur) return prev;
            return {
              ...prev,
              [cacheKey]: { ...cur, staleness: payload.staleness },
            };
          });
        }
      } catch {
        // Non-fatal; allow retry on revisit
      } finally {
        stalenessInFlightKeysRef.current.delete(cacheKey);
      }
    };

    void checkStale();
    return () => {
      cancelled = true;
    };
  }, [analysis.id, selection, explanations, filesState]);

  const handleExplain = useCallback(
    async (targetType: "file" | "folder", targetKey: string) => {
      const cacheKey = `${targetType}:${targetKey}`;
      const requestSeq = (explainRequestSeqRef.current[cacheKey] ?? 0) + 1;
      explainRequestSeqRef.current[cacheKey] = requestSeq;

      setExplainingKeys((prev) => ({ ...prev, [cacheKey]: true }));
      setExplainErrors((prev) => {
        if (!(cacheKey in prev)) return prev;
        const next = { ...prev };
        delete next[cacheKey];
        return next;
      });

      try {
        const res = await fetch(`/api/analyses/${analysis.id}/explain`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ targetType, targetKey }),
        });

        const payload = (await res.json()) as {
          error?: string;
          content?: string;
          cached?: boolean;
          model?: string;
          contentHash?: string;
          staleness?: StalenessResult;
          tracing?: TracingStatusInfo;
        };

        if (explainRequestSeqRef.current[cacheKey] !== requestSeq) {
          return;
        }

        if (payload.tracing) {
          setTracingStatus(payload.tracing);
        }

        if (!res.ok || !payload.content) {
          setExplainErrors((prev) => ({
            ...prev,
            [cacheKey]: payload.error || "Failed to generate explanation.",
          }));
          return;
        }

        stalenessCheckedKeysRef.current.add(cacheKey);
        setExplanations((prev) => ({
          ...prev,
          [cacheKey]: {
            targetType,
            targetKey,
            content: payload.content!,
            cached: Boolean(payload.cached),
            model: payload.model || "",
            contentHash: payload.contentHash || "",
            staleness: payload.staleness,
            traced: payload.tracing?.delivered,
          },
        }));
      } catch (err) {
        if (explainRequestSeqRef.current[cacheKey] === requestSeq) {
          setExplainErrors((prev) => ({
            ...prev,
            [cacheKey]:
              err instanceof Error
                ? err.message
                : "Failed to generate explanation.",
          }));
        }
      } finally {
        if (explainRequestSeqRef.current[cacheKey] === requestSeq) {
          setExplainingKeys((prev) => {
            if (!prev[cacheKey]) return prev;
            const next = { ...prev };
            delete next[cacheKey];
            return next;
          });
        }
      }
    },
    [analysis.id]
  );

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
      const nodeId = folding.fileToNodeId.get(filePath);
      if (nodeId) {
        setFocusRequest({ nodeId, seq: Date.now() });
      }
    },
    [handleSelectFile, folding.fileToNodeId]
  );

  const handleOpenFolderOnMap = useCallback(
    (folderPath: string) => {
      const nodeId = folding.folderToNodeId.get(folderPath) ?? folderPath;
      setSelection({ type: "node", id: nodeId });
      setActiveCenterView("map");
      setFocusRequest({ nodeId, seq: Date.now() });
    },
    [folding.folderToNodeId]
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
        tracingConfigured={tracingStatus.configured}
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
                {effectiveCategories.length}
              </span>
            )}
          </div>

          {/* Categories List */}
          <div className="flex-1 overflow-y-auto p-2 space-y-1">
            {effectiveCategories.map((category) => {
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
                data={effectiveData}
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
                focusRequest={focusRequest}
              />
            )}
          </div>
        </main>

        {/* Column 3: Right Detail Pane */}
        <DetailPane
          data={effectiveData}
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
          explanations={explanations}
          explainingKeys={explainingKeys}
          explainErrors={explainErrors}
          onExplain={handleExplain}
          onFocusFile={handleOpenFileOnMap}
          onFocusFolder={handleOpenFolderOnMap}
          onRerun={analysis.projects?.repo_url ? handleRerun : undefined}
          isRerunning={isRerunning}
          tracingStatus={tracingStatus}
          isClassifyingRoles={isClassifyingRoles}
        />
      </div>
    </div>
  );
}
