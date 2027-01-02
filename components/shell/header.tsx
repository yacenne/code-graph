"use client";

import React from "react";
import Link from "next/link";
import {
  OrganizationSwitcher,
  InviteMembersButton,
  UserButton,
} from "@clerk/nextjs";
import { ThemeControl } from "@/components/theme/theme-control";
import type { OrganizationSummary } from "@/lib/auth/org";

interface HeaderProps {
  organization?: OrganizationSummary | null;
  orgRole?: string | null;
  repositoryName?: string;
  branch?: string | null;
  commitHash?: string | null;
  onRerun?: () => void;
  isRerunning?: boolean;
  tracingConfigured?: boolean;
}

export function Header({
  organization,
  orgRole,
  repositoryName,
  branch,
  commitHash,
  onRerun,
  isRerunning,
  tracingConfigured,
}: HeaderProps) {
  return (
    <header className="h-11 border-b border-surface-border bg-surface px-3 flex items-center justify-between gap-4 select-none">
      {/* Brand & Team Context */}
      <div className="flex items-center gap-3">
        <Link
          href="/"
          className="flex items-center gap-1.5 font-mono text-xs font-bold tracking-tight text-foreground"
        >
          <span className="flex h-5 w-5 items-center justify-center rounded bg-foreground text-background font-black text-[10px]">
            C
          </span>
          <span>Cartograph</span>
        </Link>

        <span className="text-surface-border">/</span>

        {repositoryName ? (
          <div className="flex items-center gap-2">
            <div className="flex items-center gap-2 rounded border border-surface-border bg-surface-subtle px-2 py-0.5 text-xs font-mono">
              <span className="font-semibold text-foreground">
                {repositoryName}
              </span>
              {(branch || commitHash) && (
                <span className="text-[10px] text-muted-text">
                  {branch ?? "—"} @ {commitHash ? commitHash.slice(0, 7) : "—"}
                </span>
              )}
            </div>
            <Link
              href="/"
              className="h-6 px-2 text-xs font-mono rounded border border-surface-border bg-surface-subtle text-muted-text hover:text-foreground hover:bg-surface transition-colors flex items-center gap-1"
            >
              <span>← Dashboard</span>
            </Link>
            {onRerun && (
              <button
                type="button"
                onClick={onRerun}
                disabled={isRerunning}
                className="h-6 px-2 text-xs font-mono rounded border border-surface-border bg-surface-subtle text-muted-text hover:text-foreground hover:bg-surface transition-colors flex items-center gap-1 cursor-pointer disabled:opacity-50"
                title="Re-run repository analysis from latest commit"
              >
                <span>{isRerunning ? "Re-running..." : "Re-run"}</span>
              </button>
            )}
            {tracingConfigured === false && (
              <span
                className="h-6 px-2 text-[10px] font-mono rounded border border-amber-500/40 bg-amber-500/10 text-amber-500 flex items-center"
                title="LANGSMITH_API_KEY is missing; AI calls succeed without tracing."
              >
                Tracing off
              </span>
            )}
          </div>
        ) : (
          <>
            {/* Server-rendered Organization Badge */}
            {organization ? (
              <div
                data-testid="server-org-badge"
                className="flex items-center gap-2 rounded border border-surface-border bg-surface-subtle px-2 py-0.5 text-xs font-mono"
              >
                <span className="font-semibold text-foreground">
                  {organization.name}
                </span>
                {orgRole && (
                  <span className="text-[10px] text-muted-text uppercase tracking-wider">
                    [{orgRole.replace("org:", "")}]
                  </span>
                )}
              </div>
            ) : (
              <span className="text-xs font-mono text-muted-text">
                No active team
              </span>
            )}

            {/* Clerk Organization Switcher & Member Invitation */}
            <div className="flex items-center gap-1.5">
              <OrganizationSwitcher
                hidePersonal={true}
                afterSelectOrganizationUrl="/"
            afterCreateOrganizationUrl="/"
            afterLeaveOrganizationUrl="/"
            appearance={{
              elements: {
                rootBox: "flex items-center",
                organizationSwitcherTrigger:
                  "h-7 px-2.5 text-xs font-mono rounded border border-surface-border bg-surface-subtle text-foreground hover:bg-surface hover:text-foreground transition-colors cursor-pointer flex items-center gap-1.5 shadow-none",
                organizationPreview: "flex items-center gap-1.5",
                organizationPreviewTextContainer: "flex items-center",
                organizationPreviewMainIdentifier:
                  "text-foreground text-xs font-mono font-medium",
                organizationSwitcherTriggerIcon:
                  "text-foreground opacity-80",
                organizationSwitcherPopoverCard:
                  "bg-surface border border-surface-border text-foreground shadow-lg font-mono text-xs",
                organizationSwitcherPopoverActions:
                  "text-foreground",
                organizationSwitcherPopoverActionButton:
                  "text-foreground hover:bg-surface-subtle font-mono text-xs",
                organizationListItem:
                  "text-foreground hover:bg-surface-subtle font-mono text-xs",
                organizationPreviewSecondaryIdentifier:
                  "text-muted-text text-[11px]",
              },
            }}
          />

          <InviteMembersButton>
            <button
              type="button"
              className="h-6 px-2 text-xs font-mono rounded border border-surface-border bg-surface-subtle text-muted-text hover:text-foreground hover:bg-surface transition-colors cursor-pointer flex items-center gap-1"
              title="Invite members to this organization"
            >
              <span>+</span>
              <span>Invite</span>
            </button>
          </InviteMembersButton>
        </div>
      </>
    )}
  </div>

      {/* Controls: Theme & User Session */}
      <div className="flex items-center gap-3">
        <ThemeControl />
        <div className="flex items-center">
          <UserButton
            appearance={{
              elements: {
                userButtonAvatarBox: "h-6 w-6 rounded",
              },
            }}
          />
        </div>
      </div>
    </header>
  );
}
