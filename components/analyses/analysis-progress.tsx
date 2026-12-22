"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useAuth } from "@clerk/nextjs";
import { Header } from "@/components/shell/header";
import type { OrganizationSummary } from "@/lib/auth/org";
import type { AnalysisItem } from "@/lib/supabase/analyses";
import {
  createBrowserSupabaseClient,
  resolveBrowserSupabaseToken,
  type RealtimeProgressPayload,
} from "@/lib/supabase/client";

const PIPELINE_STAGES = [
  {
    id: "fetch",
    label: "fetch",
    description: "Download public archive and resolve branch commit",
  },
  {
    id: "select",
    label: "select",
    description: "Walk repository tree and select TS/JS source modules",
  },
  {
    id: "parse",
    label: "parse",
    description: "Extract AST imports, re-exports, and resolve module edges",
  },
  {
    id: "store",
    label: "store",
    description: "Write files, edges, and coverage report to storage",
  },
] as const;

type StageId = (typeof PIPELINE_STAGES)[number]["id"];

const STAGE_ORDER: Record<string, number> = {
  pending: -1,
  fetch: 0,
  select: 1,
  parse: 2,
  store: 3,
  completed: 4,
};

const STALE_THRESHOLD_MS = 5 * 60 * 1000;

interface AnalysisProgressProps {
  organization: OrganizationSummary | null;
  orgRole?: string | null;
  initialAnalysis: AnalysisItem;
}

function getStageState(
  stageId: StageId,
  analysis: AnalysisItem
): "pending" | "active" | "done" | "failed" {
  if (analysis.status === "completed" || analysis.stage === "completed") {
    return "done";
  }

  if (analysis.status === "failed" || analysis.stage === "failed") {
    const failedIdx = STAGE_ORDER[analysis.failed_stage ?? "fetch"] ?? 0;
    const currentIdx = STAGE_ORDER[stageId] ?? 0;
    if (currentIdx < failedIdx) return "done";
    if (currentIdx === failedIdx) return "failed";
    return "pending";
  }

  const activeIdx = STAGE_ORDER[analysis.stage ?? "fetch"] ?? 0;
  const currentIdx = STAGE_ORDER[stageId] ?? 0;
  if (currentIdx < activeIdx) return "done";
  if (currentIdx === activeIdx) return "active";
  return "pending";
}

export function AnalysisProgress({
  organization,
  orgRole,
  initialAnalysis,
}: AnalysisProgressProps) {
  const router = useRouter();
  const { getToken, isLoaded } = useAuth();
  const [liveAnalysis, setLiveAnalysis] = useState<AnalysisItem | null>(null);
  const [channelState, setChannelState] = useState<
    "idle" | "connecting" | "subscribed" | "error"
  >("idle");
  const [isRerunning, setIsRerunning] = useState(false);
  const [rerunError, setRerunError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [subscribeEpoch, setSubscribeEpoch] = useState(0);
  const initialRef = useRef(initialAnalysis);
  const didRefreshForCompletionRef = useRef(false);

  useEffect(() => {
    initialRef.current = initialAnalysis;
  }, [initialAnalysis]);

  const analysis =
    liveAnalysis &&
    Date.parse(liveAnalysis.updated_at) >= Date.parse(initialAnalysis.updated_at)
      ? liveAnalysis
      : initialAnalysis;

  const isRunning =
    analysis.status === "analyzing" || analysis.status === "pending";
  const isStale =
    isRunning && nowMs - Date.parse(analysis.updated_at) > STALE_THRESHOLD_MS;

  useEffect(() => {
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!isLoaded) return;

    let active = true;
    const supabase = createBrowserSupabaseClient(getToken);
    const topic = `analysis:${initialAnalysis.id}`;

    const channel = supabase.channel(topic, {
      config: { private: true },
    });

    const triggerCompletionTransition = () => {
      if (!didRefreshForCompletionRef.current) {
        didRefreshForCompletionRef.current = true;
        router.refresh();
      }
    };

    const applyPayload = (payload: RealtimeProgressPayload) => {
      setLiveAnalysis((prev) => {
        const base = prev ?? initialRef.current;
        return {
          ...base,
          status: payload.status,
          stage: payload.stage,
          stage_message: payload.message,
          failed_stage: payload.failed_stage,
          error_message: payload.error_message,
          file_count: payload.file_count,
          edge_count: payload.edge_count,
          coverage_percent: payload.coverage_percent,
          updated_at: payload.updated_at,
        };
      });

      if (payload.status === "completed") {
        triggerCompletionTransition();
      }
    };

    const reconcileOnce = async () => {
      const { data } = await supabase
        .from("analyses")
        .select(
          "id, organization_id, project_id, status, stage, stage_message, failed_stage, commit_hash, branch, file_count, edge_count, coverage_percent, error_message, created_at, updated_at"
        )
        .eq("id", initialAnalysis.id)
        .maybeSingle();

      if (active && data) {
        const updated = data as Partial<AnalysisItem>;
        setLiveAnalysis((prev) => ({
          ...(prev ?? initialRef.current),
          ...updated,
        }));
        if (updated.status === "completed") {
          triggerCompletionTransition();
        }
      }
    };

    async function connect() {
      setChannelState("connecting");
      const token = await resolveBrowserSupabaseToken(getToken);
      if (!active) return;

      if (token) {
        await supabase.realtime.setAuth(token);
      }

      channel
        .on("broadcast", { event: "progress" }, (msg) => {
          if (!active) return;
          const payload = msg.payload as RealtimeProgressPayload | undefined;
          if (payload && payload.analysis_id === initialAnalysis.id) {
            applyPayload(payload);
          }
        })
        .subscribe((status) => {
          if (!active) return;
          if (status === "SUBSCRIBED") {
            setChannelState("subscribed");
            void reconcileOnce();
          } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
            setChannelState("error");
          }
        });
    }

    void connect();

    return () => {
      active = false;
      void supabase.removeChannel(channel);
    };
  }, [getToken, initialAnalysis.id, isLoaded, router, subscribeEpoch]);

  const handleRerun = async () => {
    const repoUrl = analysis.projects?.repo_url;
    if (!repoUrl || isRerunning) return;

    setIsRerunning(true);
    setRerunError(null);
    didRefreshForCompletionRef.current = false;

    try {
      const response = await fetch("/api/analyses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoUrl, forceRerun: true }),
      });

      const body = (await response.json()) as { error?: string };
      if (!response.ok) {
        setRerunError(body.error ?? "Failed to restart repository analysis.");
        return;
      }

      setLiveAnalysis({
        ...analysis,
        status: "analyzing",
        stage: "fetch",
        stage_message: "Fetching repository metadata and archive...",
        failed_stage: null,
        error_message: null,
        file_count: 0,
        edge_count: 0,
        coverage_percent: 0,
        updated_at: new Date().toISOString(),
      });
      setSubscribeEpoch((n) => n + 1);
    } catch {
      setRerunError("Network error while restarting analysis.");
    } finally {
      setIsRerunning(false);
    }
  };

  const repoDisplayName = analysis.projects?.repo_url
    ? analysis.projects.repo_url.replace("https://github.com/", "")
    : analysis.projects?.name ?? "repository";

  return (
    <div className="flex h-screen w-screen flex-col bg-background text-foreground overflow-hidden font-sans">
      <Header
        organization={organization}
        orgRole={orgRole}
        repositoryName={repoDisplayName}
      />

      <main className="flex-1 overflow-y-auto bg-background">
        <div className="mx-auto max-w-2xl px-6 py-8 font-mono text-xs">
          {/* Navigation & Live Channel Status */}
          <div className="mb-6 flex items-center justify-between border-b border-surface-border pb-3">
            <Link
              href="/"
              className="text-muted-text hover:text-foreground transition-colors"
            >
              ← Back to Dashboard
            </Link>
            <div className="flex items-center gap-2 text-[10px] uppercase tracking-wider text-muted-text">
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  channelState === "subscribed"
                    ? "bg-emerald-500"
                    : channelState === "error"
                    ? "bg-rose-500"
                    : "bg-muted-text"
                }`}
              />
              <span>
                channel:{" "}
                {channelState === "subscribed"
                  ? "live"
                  : channelState === "error"
                  ? "disconnected"
                  : "connecting"}
              </span>
            </div>
          </div>

          {/* Repository Header */}
          <div className="mb-6 rounded border border-surface-border bg-surface p-4">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <div className="text-[10px] uppercase tracking-wider text-muted-text mb-1">
                  Repository Analysis
                </div>
                <h1 className="text-sm font-semibold text-foreground truncate">
                  {analysis.projects?.name ?? repoDisplayName}
                </h1>
                {analysis.projects?.repo_url && (
                  <div className="mt-0.5 text-[11px] text-muted-text truncate">
                    {analysis.projects.repo_url}
                  </div>
                )}
              </div>

              <div className="shrink-0 text-right">
                <span
                  className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-[10px] font-medium ${
                    analysis.status === "completed"
                      ? "border-emerald-500/20 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                      : analysis.status === "failed"
                      ? "border-rose-500/20 bg-rose-500/10 text-rose-600 dark:text-rose-400"
                      : isStale
                      ? "border-amber-500/20 bg-amber-500/10 text-amber-600 dark:text-amber-400"
                      : "border-blue-500/20 bg-blue-500/10 text-blue-600 dark:text-blue-400"
                  }`}
                >
                  {isStale ? "stale" : analysis.status}
                </span>
                <div className="mt-1.5 text-[10px] text-muted-text">
                  {analysis.branch ?? "—"} @{" "}
                  {analysis.commit_hash ? analysis.commit_hash.slice(0, 7) : "—"}
                </div>
              </div>
            </div>

            {analysis.stage_message && (
              <div className="mt-3 border-t border-surface-border pt-2.5 text-[11px] text-foreground">
                <span className="text-muted-text mr-2">[{analysis.stage}]</span>
                <span>{analysis.stage_message}</span>
              </div>
            )}
          </div>

          {/* Stale Warning */}
          {isStale && (
            <div className="mb-6 rounded border border-amber-500/30 bg-amber-500/10 p-3 text-[11px] text-amber-700 dark:text-amber-300 flex items-center justify-between gap-4">
              <div>
                <div className="font-semibold">Run appears stalled</div>
                <div className="mt-0.5 opacity-90">
                  No stage progress recorded in over 5 minutes (last stage:{" "}
                  {analysis.stage}). The worker process may have stopped.
                </div>
              </div>
              <button
                type="button"
                onClick={handleRerun}
                disabled={isRerunning}
                className="shrink-0 rounded border border-amber-500/40 bg-surface px-2.5 py-1 text-[11px] font-medium text-foreground hover:bg-surface-subtle cursor-pointer disabled:opacity-50"
              >
                {isRerunning ? "Restarting..." : "Re-run"}
              </button>
            </div>
          )}

          {/* Named Stages List */}
          <div className="rounded border border-surface-border bg-surface divide-y divide-surface-border">
            <div className="px-4 py-2 bg-surface-subtle text-[10px] uppercase tracking-wider text-muted-text flex items-center justify-between">
              <span>Pipeline Stages</span>
              <span>stage: {analysis.stage}</span>
            </div>

            {PIPELINE_STAGES.map((stageDef, index) => {
              const state = getStageState(stageDef.id, analysis);

              return (
                <div
                  key={stageDef.id}
                  className={`px-4 py-3 flex items-start justify-between gap-4 ${
                    state === "active"
                      ? "bg-accent/5"
                      : state === "failed"
                      ? "bg-rose-500/5"
                      : ""
                  }`}
                >
                  <div className="flex items-start gap-3 min-w-0">
                    <span
                      className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border text-[10px] ${
                        state === "done"
                          ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                          : state === "active"
                          ? "border-accent bg-accent/15 text-accent font-bold"
                          : state === "failed"
                          ? "border-rose-500/40 bg-rose-500/15 text-rose-600 dark:text-rose-400"
                          : "border-surface-border bg-surface-subtle text-muted-text"
                      }`}
                    >
                      {state === "done"
                        ? "✓"
                        : state === "failed"
                        ? "✕"
                        : index + 1}
                    </span>

                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span
                          className={`font-semibold ${
                            state === "pending"
                              ? "text-muted-text"
                              : "text-foreground"
                          }`}
                        >
                          {stageDef.label}
                        </span>
                      </div>
                      <div className="mt-0.5 text-[11px] text-muted-text">
                        {state === "active" && analysis.stage_message
                          ? analysis.stage_message
                          : stageDef.description}
                      </div>
                    </div>
                  </div>

                  <span
                    className={`shrink-0 text-[10px] uppercase tracking-wider ${
                      state === "done"
                        ? "text-emerald-600 dark:text-emerald-400"
                        : state === "active"
                        ? "text-accent font-semibold"
                        : state === "failed"
                        ? "text-rose-600 dark:text-rose-400 font-semibold"
                        : "text-muted-text"
                    }`}
                  >
                    {state}
                  </span>
                </div>
              );
            })}
          </div>

          {/* Failure Details */}
          {analysis.status === "failed" && (
            <div className="mt-6 rounded border border-rose-500/30 bg-rose-500/10 p-4">
              <div className="flex items-center justify-between gap-4 mb-1.5">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-rose-600 dark:text-rose-400">
                  Failed in stage: {analysis.failed_stage ?? analysis.stage}
                </span>
                <button
                  type="button"
                  onClick={handleRerun}
                  disabled={isRerunning}
                  className="rounded border border-rose-500/40 bg-surface px-2.5 py-1 text-[11px] font-medium text-foreground hover:bg-surface-subtle cursor-pointer disabled:opacity-50"
                >
                  {isRerunning ? "Retrying..." : "Retry analysis"}
                </button>
              </div>
              <p className="text-[11px] text-foreground leading-relaxed">
                {analysis.error_message ?? "Analysis failed."}
              </p>
            </div>
          )}

          {/* Completed Summary */}
          {analysis.status === "completed" && (
            <div className="mt-6 rounded border border-surface-border bg-surface p-4 flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-6">
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-muted-text">
                    Files
                  </div>
                  <div className="text-sm font-semibold text-foreground tabular-nums">
                    {analysis.file_count.toLocaleString()}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-muted-text">
                    Edges
                  </div>
                  <div className="text-sm font-semibold text-foreground tabular-nums">
                    {analysis.edge_count.toLocaleString()}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-muted-text">
                    Coverage
                  </div>
                  <div className="text-sm font-semibold text-foreground tabular-nums">
                    {Number(analysis.coverage_percent).toFixed(1)}%
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleRerun}
                  disabled={isRerunning}
                  className="rounded border border-surface-border bg-surface-subtle px-3 py-1.5 text-[11px] text-foreground hover:bg-surface cursor-pointer disabled:opacity-50"
                >
                  {isRerunning ? "Re-running..." : "Re-run analysis"}
                </button>
              </div>
            </div>
          )}

          {rerunError && (
            <div className="mt-3 text-[11px] text-rose-500">{rerunError}</div>
          )}
        </div>
      </main>
    </div>
  );
}
