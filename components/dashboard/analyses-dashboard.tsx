"use client";

import React, { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { AnalysisItem } from "@/lib/supabase/analyses";

export const STALE_RUN_THRESHOLD_MS = 5 * 60 * 1000;

export function isAnalysisStale(analysis: AnalysisItem, nowMs: number): boolean {
  const status = analysis.status.toLowerCase();
  if (status !== "pending" && status !== "analyzing" && status !== "running") {
    return false;
  }
  const updatedMs = Date.parse(analysis.updated_at);
  if (!Number.isFinite(updatedMs)) return false;
  return nowMs - updatedMs > STALE_RUN_THRESHOLD_MS;
}

interface AnalysesDashboardProps {
  analyses: AnalysisItem[];
  selectedId?: string;
  nowMs: number;
  onSelectAnalysis?: (analysis: AnalysisItem) => void;
}

export function AnalysesDashboard({
  analyses,
  selectedId,
  nowMs,
  onSelectAnalysis,
}: AnalysesDashboardProps) {
  const router = useRouter();
  const [activeId, setActiveId] = useState<string | undefined>(
    selectedId ?? analyses[0]?.id
  );
  const [repoUrl, setRepoUrl] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const handleSelect = (analysis: AnalysisItem) => {
    setActiveId(analysis.id);
    onSelectAnalysis?.(analysis);
  };

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmed = repoUrl.trim();
    if (!trimmed) {
      setSubmitError("Paste a public GitHub repository URL.");
      return;
    }

    setIsSubmitting(true);
    setSubmitError(null);

    try {
      const response = await fetch("/api/analyses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoUrl: trimmed }),
      });

      const body = (await response.json()) as {
        analysisId?: string;
        error?: string;
      };

      if (!response.ok || !body.analysisId) {
        setSubmitError(body.error ?? "Could not start repository analysis.");
        setIsSubmitting(false);
        return;
      }

      router.push(`/analyses/${body.analysisId}`);
    } catch {
      setSubmitError("Network error while submitting repository URL.");
      setIsSubmitting(false);
    }
  };

  const getStatusBadge = (analysis: AnalysisItem) => {
    const status = analysis.status.toLowerCase();
    const stale = isAnalysisStale(analysis, nowMs);

    if (stale) {
      return (
        <span className="inline-flex items-center gap-1.5 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-mono font-medium text-amber-600 dark:text-amber-400">
          <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
          stale{analysis.stage ? ` · ${analysis.stage}` : ""}
        </span>
      );
    }

    switch (status) {
      case "completed":
        return (
          <span className="inline-flex items-center gap-1.5 rounded border border-emerald-500/20 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-mono font-medium text-emerald-600 dark:text-emerald-400">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
            completed
          </span>
        );
      case "analyzing":
      case "running":
        return (
          <span className="inline-flex items-center gap-1.5 rounded border border-blue-500/20 bg-blue-500/10 px-1.5 py-0.5 text-[10px] font-mono font-medium text-blue-600 dark:text-blue-400">
            <span className="h-1.5 w-1.5 rounded-full bg-blue-500" />
            {analysis.stage && analysis.stage !== "analyzing"
              ? `analyzing · ${analysis.stage}`
              : "analyzing"}
          </span>
        );
      case "failed":
        return (
          <span className="inline-flex items-center gap-1.5 rounded border border-rose-500/20 bg-rose-500/10 px-1.5 py-0.5 text-[10px] font-mono font-medium text-rose-600 dark:text-rose-400">
            <span className="h-1.5 w-1.5 rounded-full bg-rose-500" />
            failed{analysis.failed_stage ? ` · ${analysis.failed_stage}` : ""}
          </span>
        );
      case "pending":
      default:
        return (
          <span className="inline-flex items-center gap-1.5 rounded border border-surface-border bg-surface-subtle px-1.5 py-0.5 text-[10px] font-mono font-medium text-muted-text">
            <span className="h-1.5 w-1.5 rounded-full bg-muted-text" />
            pending
          </span>
        );
    }
  };

  const formatDate = (isoString: string) => {
    try {
      const date = new Date(isoString);
      return date.toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
    } catch {
      return isoString;
    }
  };

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-background">
      {/* Repository URL Form */}
      <div className="border-b border-surface-border bg-surface/60 px-3 py-2.5">
        <form onSubmit={handleSubmit} className="flex items-center gap-2 font-mono text-xs">
          <label htmlFor="repo-url-input" className="sr-only">
            Public GitHub repository URL
          </label>
          <input
            id="repo-url-input"
            type="text"
            value={repoUrl}
            onChange={(e) => {
              setRepoUrl(e.target.value);
              if (submitError) setSubmitError(null);
            }}
            placeholder="https://github.com/owner/repository"
            disabled={isSubmitting}
            className="flex-1 rounded border border-surface-border bg-background px-2.5 py-1.5 text-xs font-mono text-foreground placeholder:text-muted-text focus:border-accent focus:outline-none disabled:opacity-60"
          />
          <button
            type="submit"
            disabled={isSubmitting}
            className="rounded border border-accent bg-accent px-3 py-1.5 text-xs font-mono font-medium text-white hover:opacity-90 transition-opacity cursor-pointer disabled:opacity-50 shrink-0"
          >
            {isSubmitting ? "Starting..." : "Analyse"}
          </button>
        </form>
        {submitError && (
          <div className="mt-1.5 font-mono text-[11px] text-rose-500">
            {submitError}
          </div>
        )}
      </div>

      {analyses.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center p-8 text-center select-none bg-background">
          <div className="max-w-sm rounded border border-surface-border bg-surface p-6 font-mono text-xs">
            <div className="mb-2 text-foreground font-semibold uppercase tracking-wider text-[11px]">
              No Analyses Found
            </div>
            <p className="text-muted-text text-[11px] leading-relaxed">
              Paste a public GitHub repository URL above to fetch, parse, and map its dependency graph.
            </p>
          </div>
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto">
          <table className="w-full border-collapse text-left font-mono text-xs">
            <thead>
              <tr className="border-b border-surface-border bg-surface-subtle text-[10px] uppercase tracking-wider text-muted-text">
                <th className="py-2 px-3 font-medium">Repository / Project</th>
                <th className="py-2 px-3 font-medium">Branch &amp; Commit</th>
                <th className="py-2 px-3 font-medium">State</th>
                <th className="py-2 px-3 font-medium text-right">Files</th>
                <th className="py-2 px-3 font-medium text-right">Edges</th>
                <th className="py-2 px-3 font-medium text-right">Coverage</th>
                <th className="py-2 px-3 font-medium text-right">Timestamp</th>
                <th className="py-2 px-3 font-medium text-right">Run</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-surface-border">
              {analyses.map((analysis) => {
                const isSelected = analysis.id === (selectedId ?? activeId);
                const projectName = analysis.projects?.name ?? "unnamed-project";
                const commitShort = analysis.commit_hash
                  ? analysis.commit_hash.slice(0, 7)
                  : "—";

                return (
                  <tr
                    key={analysis.id}
                    onClick={() => handleSelect(analysis)}
                    className={`group cursor-pointer transition-colors ${
                      isSelected
                        ? "bg-accent/10 border-l-2 border-l-accent"
                        : "hover:bg-surface-subtle/70"
                    }`}
                  >
                    {/* Project name / repository */}
                    <td className="py-2.5 px-3">
                      <div className="font-semibold text-foreground flex items-center gap-1.5">
                        <Link
                          href={`/analyses/${analysis.id}`}
                          onClick={(e) => e.stopPropagation()}
                          className="hover:text-accent hover:underline"
                        >
                          {projectName}
                        </Link>
                        {analysis.projects?.repo_url && (
                          <span className="text-[10px] text-muted-text font-normal truncate max-w-[160px]">
                            {analysis.projects.repo_url.replace("https://github.com/", "")}
                          </span>
                        )}
                      </div>
                    </td>

                    {/* Branch & Commit */}
                    <td className="py-2.5 px-3">
                      <div className="flex items-center gap-1.5 text-foreground text-[11px]">
                        <span className="rounded bg-surface-subtle px-1 py-0.2 text-[10px] text-muted-text">
                          {analysis.branch ?? "—"}
                        </span>
                        <span className="text-muted-text">@</span>
                        <span className="text-foreground">{commitShort}</span>
                      </div>
                    </td>

                    {/* Status */}
                    <td className="py-2.5 px-3">
                      <div className="flex flex-col items-start gap-1">
                        {getStatusBadge(analysis)}
                        {analysis.status === "failed" && analysis.error_message && (
                          <span
                            className="text-[10px] text-rose-500 max-w-[220px] truncate"
                            title={analysis.error_message}
                          >
                            {analysis.error_message}
                          </span>
                        )}
                        {analysis.status === "analyzing" && analysis.stage_message && (
                          <span
                            className="text-[10px] text-muted-text max-w-[220px] truncate"
                            title={analysis.stage_message}
                          >
                            {analysis.stage_message}
                          </span>
                        )}
                      </div>
                    </td>

                    {/* File Count */}
                    <td className="py-2.5 px-3 text-right text-foreground">
                      {analysis.file_count.toLocaleString()}
                    </td>

                    {/* Edge Count */}
                    <td className="py-2.5 px-3 text-right text-foreground">
                      {analysis.edge_count.toLocaleString()}
                    </td>

                    {/* Coverage */}
                    <td className="py-2.5 px-3 text-right">
                      <span className="font-medium text-foreground">
                        {Number(analysis.coverage_percent).toFixed(1)}%
                      </span>
                    </td>

                    {/* Timestamp */}
                    <td className="py-2.5 px-3 text-right text-[11px] text-muted-text">
                      {formatDate(analysis.updated_at || analysis.created_at)}
                    </td>

                    {/* Open */}
                    <td className="py-2.5 px-3 text-right">
                      <Link
                        href={`/analyses/${analysis.id}`}
                        onClick={(e) => e.stopPropagation()}
                        className="rounded border border-surface-border bg-surface-subtle px-2 py-0.5 text-[10px] text-muted-text hover:text-foreground hover:bg-surface"
                      >
                        Open →
                      </Link>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
