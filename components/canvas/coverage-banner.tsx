"use client";

import React, { useState } from "react";
import type { CoverageReport } from "@/lib/parser/types";

interface CoverageBannerProps {
  coveragePercent: number;
  coverage: CoverageReport;
}

/**
 * Displays a coverage banner on the map whenever import resolution is partial.
 * Collapses to a single line that still names the exact coverage percentage,
 * so a partial graph can never look complete.
 */
export function CoverageBanner({
  coveragePercent,
  coverage,
}: CoverageBannerProps) {
  const [collapsed, setCollapsed] = useState(false);

  const unresolvedCount = coverage.imports.unresolved;
  const totalImports = coverage.imports.total;
  const isPartial = coveragePercent < 100 || unresolvedCount > 0;

  if (!isPartial) {
    return null;
  }

  const formattedPct = `${Number(coveragePercent).toFixed(1)}%`;
  const sampleUnresolved = coverage.unresolvedImports.slice(0, 5);

  if (collapsed) {
    return (
      <div
        role="region"
        aria-label="Partial graph coverage notice"
        className="border-b border-amber-500/30 bg-amber-500/10 px-3 py-1 font-mono text-[11px] text-amber-800 dark:text-amber-200 flex items-center justify-between gap-3 shrink-0"
      >
        <div className="flex items-center gap-2 min-w-0 truncate">
          <span className="h-1.5 w-1.5 rounded-full bg-amber-500 shrink-0" />
          <span className="font-semibold">
            Partial graph — {formattedPct} coverage
          </span>
          <span className="text-amber-700/80 dark:text-amber-300/80 truncate">
            ({unresolvedCount} of {totalImports} imports unresolved;{" "}
            {coverage.filesParsed}/{coverage.filesFound} files parsed)
          </span>
        </div>
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          className="shrink-0 text-[10px] uppercase tracking-wider underline hover:no-underline cursor-pointer"
        >
          Details
        </button>
      </div>
    );
  }

  return (
    <div
      role="region"
      aria-label="Partial graph coverage notice"
      className="border-b border-amber-500/30 bg-amber-500/10 px-3 py-2 font-mono text-[11px] text-amber-900 dark:text-amber-200 shrink-0"
    >
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-2 min-w-0">
          <span className="h-1.5 w-1.5 rounded-full bg-amber-500 shrink-0" />
          <span className="font-semibold">
            Partial dependency graph — {formattedPct} import coverage
          </span>
          <span className="text-amber-800/80 dark:text-amber-300/80">
            ({unresolvedCount} unresolved of {totalImports} imports ·{" "}
            {coverage.filesParsed} code files parsed, {coverage.filesSkipped} skipped)
          </span>
        </div>

        <button
          type="button"
          onClick={() => setCollapsed(true)}
          className="shrink-0 rounded border border-amber-500/30 bg-surface/60 px-2 py-0.5 text-[10px] uppercase tracking-wider text-foreground hover:bg-surface cursor-pointer"
        >
          Collapse
        </button>
      </div>

      {sampleUnresolved.length > 0 && (
        <ul className="mt-1.5 space-y-0.5 border-t border-amber-500/20 pt-1.5 text-[10px] text-amber-900/90 dark:text-amber-200/90">
          {sampleUnresolved.map((item, idx) => (
            <li
              key={`${item.sourceFile}:${item.line ?? idx}:${item.specifier}`}
              className="truncate"
            >
              <span className="font-semibold">
                {item.sourceFile}
                {item.line ? `:${item.line}` : ""}
              </span>{" "}
              <span className="opacity-75">→</span>{" "}
              <span>&quot;{item.specifier}&quot;</span>{" "}
              <span className="opacity-75">— {item.reason}</span>
            </li>
          ))}
          {unresolvedCount > sampleUnresolved.length && (
            <li className="opacity-75">
              … and {unresolvedCount - sampleUnresolved.length} more unresolved imports
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
