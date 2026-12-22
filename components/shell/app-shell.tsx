"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "@clerk/nextjs";
import { Header } from "./header";
import {
  AnalysesDashboard,
  isAnalysisStale,
} from "@/components/dashboard/analyses-dashboard";
import type { OrganizationSummary } from "@/lib/auth/org";
import type { AnalysisItem } from "@/lib/supabase/analyses";
import {
  createBrowserSupabaseClient,
  resolveBrowserSupabaseToken,
  type RealtimeProgressPayload,
} from "@/lib/supabase/client";

interface AppShellProps {
  organization: OrganizationSummary | null;
  orgRole?: string | null;
  analyses?: AnalysisItem[];
}

export function AppShell({
  organization,
  orgRole,
  analyses = [],
}: AppShellProps) {
  const { getToken, isLoaded } = useAuth();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [livePatches, setLivePatches] = useState<
    Record<string, Partial<AnalysisItem>>
  >({});
  const [extraRows, setExtraRows] = useState<AnalysisItem[]>([]);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const knownIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    knownIdsRef.current = new Set([
      ...analyses.map((a) => a.id),
      ...extraRows.map((a) => a.id),
    ]);
  }, [analyses, extraRows]);

  useEffect(() => {
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const orgId = organization?.id;
    if (!isLoaded || !orgId) return;

    let active = true;
    const supabase = createBrowserSupabaseClient(getToken);
    const topic = `org:${orgId}:analyses`;

    const channel = supabase.channel(topic, {
      config: { private: true },
    });

    const fetchSingleRow = async (analysisId: string) => {
      const { data } = await supabase
        .from("analyses")
        .select(
          `
          id,
          organization_id,
          project_id,
          status,
          stage,
          stage_message,
          failed_stage,
          commit_hash,
          branch,
          file_count,
          edge_count,
          coverage_percent,
          error_message,
          created_at,
          updated_at,
          projects (
            id,
            name,
            repo_url
          )
        `
        )
        .eq("id", analysisId)
        .maybeSingle();

      if (active && data) {
        const item = data as unknown as AnalysisItem;
        knownIdsRef.current.add(item.id);
        setExtraRows((prev) => {
          const rest = prev.filter((r) => r.id !== item.id);
          return [item, ...rest];
        });
      }
    };

    const reconcileListOnce = async () => {
      const { data } = await supabase
        .from("analyses")
        .select(
          `
          id,
          organization_id,
          project_id,
          status,
          stage,
          stage_message,
          failed_stage,
          commit_hash,
          branch,
          file_count,
          edge_count,
          coverage_percent,
          error_message,
          created_at,
          updated_at,
          projects (
            id,
            name,
            repo_url
          )
        `
        )
        .order("created_at", { ascending: false })
        .limit(100);

      if (!active || !data) return;
      const items = data as unknown as AnalysisItem[];
      setExtraRows((prev) => {
        const map = new Map<string, AnalysisItem>();
        for (const row of prev) map.set(row.id, row);
        for (const row of items) {
          knownIdsRef.current.add(row.id);
          map.set(row.id, row);
        }
        return Array.from(map.values());
      });
    };

    async function connect() {
      const token = await resolveBrowserSupabaseToken(getToken);
      if (!active) return;

      if (token) {
        await supabase.realtime.setAuth(token);
      }

      channel
        .on("broadcast", { event: "progress" }, (msg) => {
          if (!active) return;
          const payload = msg.payload as RealtimeProgressPayload | undefined;
          if (!payload) return;

          setLivePatches((prev) => ({
            ...prev,
            [payload.analysis_id]: {
              status: payload.status,
              stage: payload.stage,
              stage_message: payload.message,
              failed_stage: payload.failed_stage,
              error_message: payload.error_message,
              file_count: payload.file_count,
              edge_count: payload.edge_count,
              coverage_percent: payload.coverage_percent,
              updated_at: payload.updated_at,
            },
          }));

          if (!knownIdsRef.current.has(payload.analysis_id)) {
            void fetchSingleRow(payload.analysis_id);
          }
        })
        .subscribe((status) => {
          if (active && status === "SUBSCRIBED") {
            void reconcileListOnce();
          }
        });
    }

    void connect();

    return () => {
      active = false;
      void supabase.removeChannel(channel);
    };
  }, [getToken, isLoaded, organization?.id]);

  const orgId = organization?.id;

  // Merge SSR rows + live extra rows + Realtime broadcast patches cleanly during render
  const mergedAnalyses = useMemo(() => {
    const byId = new Map<string, AnalysisItem>();
    for (const row of analyses) {
      byId.set(row.id, row);
    }
    for (const row of extraRows) {
      if (!orgId || row.organization_id === orgId) {
        const existing = byId.get(row.id);
        if (
          !existing ||
          Date.parse(row.updated_at) >= Date.parse(existing.updated_at)
        ) {
          byId.set(row.id, row);
        }
      }
    }

    return Array.from(byId.values())
      .map((row) => {
        const patch = livePatches[row.id];
        if (
          patch &&
          patch.updated_at &&
          Date.parse(patch.updated_at) >= Date.parse(row.updated_at)
        ) {
          return { ...row, ...patch };
        }
        return row;
      })
      .sort(
        (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)
      );
  }, [analyses, extraRows, livePatches, orgId]);

  // Derive selected analysis during render (React 19 pattern: no setState inside useEffect)
  const selectedAnalysis =
    mergedAnalyses.find((a) => a.id === selectedId) ??
    mergedAnalyses[0] ??
    null;

  const selectedIsStale = selectedAnalysis
    ? isAnalysisStale(selectedAnalysis, nowMs)
    : false;

  return (
    <div className="flex h-screen w-screen flex-col bg-background text-foreground overflow-hidden font-sans">
      {/* Shell Header */}
      <Header organization={organization} orgRole={orgRole} />

      {/* Main Workspace Grid */}
      <div className="flex flex-1 overflow-hidden">
        {/* Left Panel: Files & Coverage Explorer */}
        <aside
          aria-label="File explorer and coverage"
          className="w-64 border-r border-surface-border bg-surface flex flex-col shrink-0"
        >
          <div className="flex h-8 items-center justify-between border-b border-surface-border px-3 text-[11px] font-mono uppercase tracking-wider text-muted-text">
            <span>Explorer</span>
            <span className="text-[10px]">
              {selectedAnalysis ? `${selectedAnalysis.file_count} files` : "0 files"}
            </span>
          </div>

          <div className="flex-1 overflow-y-auto p-3 font-mono text-xs text-muted-text">
            {selectedAnalysis ? (
              <div className="space-y-3">
                <div className="space-y-1">
                  <div className="text-[10px] uppercase tracking-wider text-muted-text">
                    Active Target
                  </div>
                  <div className="font-semibold text-foreground truncate">
                    {selectedAnalysis.projects?.name ?? "unnamed-project"}
                  </div>
                  <div className="text-[11px] text-muted-text truncate">
                    {selectedAnalysis.projects?.repo_url ?? "—"}
                  </div>
                </div>

                <div className="border-t border-surface-border pt-2 space-y-1">
                  <div className="text-[10px] uppercase tracking-wider text-muted-text">
                    Revision
                  </div>
                  <div className="text-[11px] text-foreground">
                    {selectedAnalysis.branch ?? "—"} @{" "}
                    <span className="text-muted-text">
                      {selectedAnalysis.commit_hash?.slice(0, 7) ?? "—"}
                    </span>
                  </div>
                </div>

                <div className="border-t border-surface-border pt-2 space-y-1">
                  <div className="text-[10px] uppercase tracking-wider text-muted-text">
                    Structure
                  </div>
                  <div className="text-[11px] text-muted-text">
                    {selectedAnalysis.status === "completed"
                      ? `${selectedAnalysis.file_count} files parsed, ${selectedAnalysis.edge_count} dependency edges resolved.`
                      : selectedIsStale
                      ? `Run stalled at "${selectedAnalysis.stage}" stage.`
                      : selectedAnalysis.status === "analyzing"
                      ? selectedAnalysis.stage_message ??
                        `Stage "${selectedAnalysis.stage}" in progress...`
                      : selectedAnalysis.status === "failed"
                      ? `Analysis failed in "${selectedAnalysis.failed_stage ?? selectedAnalysis.stage}".`
                      : "Queued for processing."}
                  </div>
                </div>
              </div>
            ) : (
              <p className="leading-relaxed">
                No analysis selected. When an analysis is recorded, repository structure and import resolution appear here.
              </p>
            )}
          </div>

          <div className="border-t border-surface-border p-2 bg-surface-subtle font-mono text-[11px] text-muted-text flex items-center justify-between">
            <span>Coverage</span>
            <span className="font-semibold text-foreground">
              {selectedAnalysis
                ? `${Number(selectedAnalysis.coverage_percent).toFixed(1)}%`
                : "0%"}
            </span>
          </div>
        </aside>

        {/* Center Canvas: Dashboard & Analyses List */}
        <main
          aria-label="Workspace dashboard and analyses canvas"
          className="flex-1 relative flex flex-col bg-background overflow-hidden"
        >
          <div className="flex h-8 items-center justify-between border-b border-surface-border px-3 text-[11px] font-mono uppercase tracking-wider text-muted-text bg-surface/50">
            <span>Analyses</span>
            <span className="text-[10px]">
              {mergedAnalyses.length}{" "}
              {mergedAnalyses.length === 1 ? "run" : "runs"}
            </span>
          </div>

          {/* Analyses Dashboard view */}
          <AnalysesDashboard
            analyses={mergedAnalyses}
            selectedId={selectedAnalysis?.id}
            nowMs={nowMs}
            onSelectAnalysis={(item) => setSelectedId(item.id)}
          />
        </main>

        {/* Right Panel: Inspector and Chat Panels */}
        <aside
          aria-label="Inspector and Assistant panels"
          className="w-80 border-l border-surface-border bg-surface flex flex-col shrink-0"
        >
          {/* Top Half: Detail / Inspector Panel */}
          <section className="flex-1 border-b border-surface-border flex flex-col overflow-hidden">
            <div className="flex h-8 items-center justify-between border-b border-surface-border px-3 text-[11px] font-mono uppercase tracking-wider text-muted-text">
              <span>Inspector</span>
              <span className="text-[10px]">
                {selectedAnalysis
                  ? selectedIsStale
                    ? "stale"
                    : selectedAnalysis.status
                  : "Metrics"}
              </span>
            </div>
            <div className="flex-1 overflow-y-auto p-3 font-mono text-xs text-muted-text">
              {selectedAnalysis ? (
                <div className="space-y-3">
                  <div className="flex items-center justify-between border-b border-surface-border pb-2">
                    <span className="text-muted-text">State</span>
                    <span className="font-semibold text-foreground uppercase text-[10px]">
                      {selectedIsStale
                        ? `stale (${selectedAnalysis.stage})`
                        : selectedAnalysis.status === "analyzing"
                        ? `${selectedAnalysis.status} (${selectedAnalysis.stage})`
                        : selectedAnalysis.status}
                    </span>
                  </div>

                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-muted-text">Files</span>
                    <span className="text-foreground">
                      {selectedAnalysis.file_count.toLocaleString()}
                    </span>
                  </div>

                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-muted-text">Edges</span>
                    <span className="text-foreground">
                      {selectedAnalysis.edge_count.toLocaleString()}
                    </span>
                  </div>

                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-muted-text">Coverage</span>
                    <span className="text-foreground">
                      {Number(selectedAnalysis.coverage_percent).toFixed(1)}%
                    </span>
                  </div>

                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-muted-text">Branch</span>
                    <span className="text-foreground">
                      {selectedAnalysis.branch ?? "—"}
                    </span>
                  </div>

                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-muted-text">Commit</span>
                    <span className="text-foreground">
                      {selectedAnalysis.commit_hash?.slice(0, 7) ?? "—"}
                    </span>
                  </div>

                  {selectedAnalysis.error_message && (
                    <div className="rounded border border-rose-500/20 bg-rose-500/10 p-2 text-[10px] text-rose-500">
                      <div className="font-bold mb-0.5">
                        Failed in {selectedAnalysis.failed_stage ?? selectedAnalysis.stage}
                      </div>
                      <div>{selectedAnalysis.error_message}</div>
                    </div>
                  )}
                </div>
              ) : (
                <p className="leading-relaxed">
                  Select an analysis on the dashboard to inspect repository metrics, revision details, and blast radius.
                </p>
              )}
            </div>
          </section>

          {/* Bottom Half: Chat / Assistant Panel */}
          <section className="flex-1 flex flex-col overflow-hidden">
            <div className="flex h-8 items-center justify-between border-b border-surface-border px-3 text-[11px] font-mono uppercase tracking-wider text-muted-text">
              <span>Assistant</span>
              <span className="text-[10px]">Graph Q&amp;A</span>
            </div>
            <div className="flex-1 overflow-y-auto p-3 font-mono text-xs text-muted-text">
              <p className="leading-relaxed">
                Ask structural questions about the codebase. Answers will be grounded exclusively in parsed dependencies.
              </p>
            </div>
            <div className="border-t border-surface-border p-2 bg-surface-subtle">
              <input
                type="text"
                disabled
                placeholder="Ask repository question..."
                className="w-full rounded border border-surface-border bg-surface px-2 py-1 text-xs font-mono text-muted-text cursor-not-allowed"
              />
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
