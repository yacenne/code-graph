"use client";

import React, { useMemo, useState } from "react";
import type { ExtractedRoute } from "@/lib/parser/types";

export interface RoutesTableProps {
  routes: readonly ExtractedRoute[];
  frameworkDisplayName: string;
  selectedFilePath?: string | null;
  repoUrl?: string | null;
  gitRef?: string | null;
  onSelectFile: (filePath: string) => void;
  onOpenOnMap: (filePath: string) => void;
}

export function RoutesTable({
  routes,
  frameworkDisplayName,
  selectedFilePath,
  repoUrl,
  gitRef,
  onSelectFile,
  onOpenOnMap,
}: RoutesTableProps) {
  const [query, setQuery] = useState("");
  const [methodFilter, setMethodFilter] = useState<string | null>(null);

  const availableMethods = useMemo(() => {
    const set = new Set<string>();
    for (const r of routes) {
      set.add(r.method);
    }
    return Array.from(set).sort();
  }, [routes]);

  const filteredRoutes = useMemo(() => {
    const q = query.trim().toLowerCase();
    return routes.filter((route) => {
      if (methodFilter !== null && route.method !== methodFilter) {
        return false;
      }
      if (!q) return true;
      return (
        route.path.toLowerCase().includes(q) ||
        route.method.toLowerCase().includes(q) ||
        route.filePath.toLowerCase().includes(q)
      );
    });
  }, [routes, query, methodFilter]);

  const buildSourceHref = (route: ExtractedRoute): string | null => {
    if (!repoUrl || !gitRef) return null;
    const base = repoUrl.replace(/\/+$/, "");
    const encodedPath = route.filePath
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    const lineFragment = route.line ? `#L${route.line}` : "";
    return `${base}/blob/${encodeURIComponent(gitRef)}/${encodedPath}${lineFragment}`;
  };

  if (routes.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center p-8 bg-background font-mono">
        <div className="max-w-md rounded border border-surface-border bg-surface p-6 text-center space-y-2">
          <div className="text-xs font-semibold uppercase tracking-wider text-foreground">
            No routes extracted
          </div>
          <p className="text-[11px] text-muted-text font-sans leading-relaxed">
            No statically recoverable routes were found for{" "}
            <span className="font-mono text-foreground">{frameworkDisplayName}</span>.
            Routes are emitted only when both the HTTP method and full path pattern
            can be read directly from syntax without guessing.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col bg-background overflow-hidden font-mono text-xs">
      {/* Filter Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-surface-border bg-surface px-3 py-2 shrink-0">
        <div className="flex items-center gap-2 flex-1 min-w-[220px] max-w-md">
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by pattern, method, or file..."
            aria-label="Filter routes"
            className="w-full rounded border border-surface-border bg-background px-2.5 py-1 text-[11px] text-foreground placeholder:text-muted-text focus:outline-none focus:border-accent"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="text-[10px] text-muted-text hover:text-foreground cursor-pointer"
            >
              clear
            </button>
          )}
        </div>

        <div className="flex items-center gap-1 flex-wrap">
          <button
            type="button"
            onClick={() => setMethodFilter(null)}
            className={`px-2 py-0.5 rounded border text-[10px] font-semibold cursor-pointer transition-colors ${
              methodFilter === null
                ? "bg-accent text-accent-foreground border-accent"
                : "bg-surface-subtle border-surface-border text-muted-text hover:text-foreground"
            }`}
          >
            All
          </button>
          {availableMethods.map((method) => {
            const isActive = methodFilter === method;
            return (
              <button
                type="button"
                key={method}
                onClick={() => setMethodFilter(method)}
                className={`px-2 py-0.5 rounded border text-[10px] font-semibold cursor-pointer transition-colors ${
                  isActive
                    ? "bg-accent text-accent-foreground border-accent"
                    : "bg-surface-subtle border-surface-border text-muted-text hover:text-foreground"
                }`}
              >
                {method}
              </button>
            );
          })}
          <span className="ml-2 text-[10px] text-muted-text tabular-nums">
            {filteredRoutes.length} / {routes.length}
          </span>
        </div>
      </div>

      {/* Dense Routes Table */}
      <div className="flex-1 overflow-auto">
        <table className="w-full border-collapse text-left">
          <thead className="sticky top-0 z-10 bg-surface-subtle border-b border-surface-border text-[10px] uppercase tracking-wider text-muted-text">
            <tr>
              <th className="py-2 px-3 w-24 font-semibold">Method</th>
              <th className="py-2 px-3 font-semibold">Pattern</th>
              <th className="py-2 px-3 font-semibold">Source File</th>
              <th className="py-2 px-3 w-28 text-right font-semibold">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-surface-border/60">
            {filteredRoutes.length === 0 ? (
              <tr>
                <td
                  colSpan={4}
                  className="py-8 text-center text-[11px] text-muted-text italic"
                >
                  No routes match the current filter.
                </td>
              </tr>
            ) : (
              filteredRoutes.map((route) => {
                const isSelected = selectedFilePath === route.filePath;
                const sourceHref = buildSourceHref(route);
                const rowKey = `${route.filePath}::${route.method}::${route.path}`;

                return (
                  <tr
                    key={rowKey}
                    className={`transition-colors ${
                      isSelected
                        ? "bg-accent/12 text-foreground"
                        : "hover:bg-surface-subtle/60 text-foreground"
                    }`}
                  >
                    <td className="py-1.5 px-3 align-middle whitespace-nowrap">
                      <span className="inline-block rounded border border-surface-border bg-surface-subtle px-1.5 py-0.5 text-[10px] font-bold tracking-wide text-foreground">
                        {route.method}
                      </span>
                    </td>
                    <td className="py-1.5 px-3 align-middle font-semibold text-[11px] text-foreground break-all">
                      <button
                        type="button"
                        onClick={() => onSelectFile(route.filePath)}
                        className="text-left hover:text-accent hover:underline focus:outline-none focus:underline cursor-pointer break-all"
                        title={`Inspect ${route.filePath} in detail pane`}
                      >
                        {route.path}
                      </button>
                    </td>
                    <td className="py-1.5 px-3 align-middle text-[11px] text-muted-text break-all">
                      <button
                        type="button"
                        onClick={() => onSelectFile(route.filePath)}
                        className="text-left hover:text-accent hover:underline focus:outline-none focus:underline cursor-pointer break-all"
                        title={`Inspect ${route.filePath} in detail pane`}
                      >
                        <span>{route.filePath}</span>
                        {route.line ? (
                          <span className="text-muted-text/70">:{route.line}</span>
                        ) : null}
                      </button>
                    </td>
                    <td className="py-1.5 px-3 align-middle text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => onOpenOnMap(route.filePath)}
                          className="rounded border border-surface-border bg-surface-subtle px-1.5 py-0.5 text-[10px] text-foreground hover:border-accent hover:text-accent cursor-pointer"
                          title="Open file on dependency map"
                        >
                          Map
                        </button>
                        {sourceHref ? (
                          <a
                            href={sourceHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="rounded border border-surface-border bg-surface-subtle px-1.5 py-0.5 text-[10px] text-muted-text hover:text-foreground hover:border-foreground/40"
                            title="Inspect exact source file on GitHub"
                          >
                            Source ↗
                          </a>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
