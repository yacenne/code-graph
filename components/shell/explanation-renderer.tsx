"use client";

import React, { useMemo } from "react";

export interface ExplanationRendererProps {
  content: string;
  filePaths: readonly string[];
  folderPaths: readonly string[];
  onSelectFile: (filePath: string) => void;
  onSelectFolder: (folderPath: string) => void;
}

type Block =
  | { type: "paragraph"; text: string }
  | { type: "list"; items: string[] };

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripStrayMarkers(text: string): string {
  return text.replace(/[`*#]/g, "");
}

function parseBlocks(raw: string): Block[] {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const blocks: Block[] = [];
  let paragraphLines: string[] = [];
  let listItems: string[] = [];

  const flushParagraph = () => {
    if (paragraphLines.length > 0) {
      blocks.push({
        type: "paragraph",
        text: paragraphLines.join(" ").trim(),
      });
      paragraphLines = [];
    }
  };

  const flushList = () => {
    if (listItems.length > 0) {
      blocks.push({ type: "list", items: listItems });
      listItems = [];
    }
  };

  let inFence = false;
  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      continue;
    }

    if (trimmed === "") {
      flushParagraph();
      flushList();
      continue;
    }

    if (inFence) {
      paragraphLines.push(trimmed.replace(/`/g, ""));
      continue;
    }

    const headingMatch = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*$/);
    if (headingMatch) {
      flushList();
      flushParagraph();
      blocks.push({
        type: "paragraph",
        text: `**${headingMatch[1].replace(/[*`#]/g, "").trim()}**`,
      });
      continue;
    }

    const bulletMatch = line.match(/^\s*(?:-|\*|\+|•)\s+(.+)$/);
    if (bulletMatch) {
      flushParagraph();
      listItems.push(bulletMatch[1].trim());
      continue;
    }

    flushList();
    paragraphLines.push(trimmed);
  }

  flushParagraph();
  flushList();

  return blocks;
}

export function ExplanationRenderer({
  content,
  filePaths,
  folderPaths,
  onSelectFile,
  onSelectFolder,
}: ExplanationRendererProps) {
  const filePathSet = useMemo(() => new Set(filePaths), [filePaths]);
  const folderPathSet = useMemo(
    () => new Set(folderPaths.filter((p) => p !== ".")),
    [folderPaths]
  );

  // Longest paths first so nested paths like `src/lib/foo.ts` match before `lib/foo.ts`
  const pathPattern = useMemo(() => {
    const allPaths = Array.from(new Set([...filePathSet, ...folderPathSet])).sort(
      (a, b) => b.length - a.length
    );
    if (allPaths.length === 0) return null;
    const alternation = allPaths.map(escapeRegex).join("|");
    return `(^|[^a-zA-Z0-9_./-])(${alternation})(?=$|[^a-zA-Z0-9_./-])`;
  }, [filePathSet, folderPathSet]);

  const blocks = useMemo(() => parseBlocks(content), [content]);

  const renderPathAwareText = (
    text: string,
    keyPrefix: string,
    insideCode: boolean
  ): React.ReactNode[] => {
    // Preserve literal code characters (such as `#` or `*`) inside inline code spans
    const clean = insideCode ? text : stripStrayMarkers(text);
    if (!pathPattern) {
      return insideCode
        ? [
            <code
              key={`${keyPrefix}-code`}
              className="rounded bg-surface-subtle px-1 py-0.5 font-mono text-[11px] text-foreground border border-surface-border/60"
            >
              {clean}
            </code>,
          ]
        : [clean];
    }

    const matcher = new RegExp(pathPattern, "g");
    const nodes: React.ReactNode[] = [];
    let lastIndex = 0;
    let idx = 0;

    for (const match of clean.matchAll(matcher)) {
      const prefix = match[1];
      const matchedPath = match[2];
      const matchStart = (match.index ?? 0) + prefix.length;

      if (matchStart > lastIndex) {
        const plain = clean.slice(lastIndex, matchStart);
        nodes.push(
          insideCode ? (
            <code
              key={`${keyPrefix}-c-${idx}`}
              className="rounded bg-surface-subtle px-1 py-0.5 font-mono text-[11px] text-foreground border border-surface-border/60"
            >
              {plain}
            </code>
          ) : (
            <React.Fragment key={`${keyPrefix}-t-${idx}`}>
              {plain}
            </React.Fragment>
          )
        );
      }

      const isFile = filePathSet.has(matchedPath);
      const isFolder = !isFile && folderPathSet.has(matchedPath);

      if (isFile || isFolder) {
        nodes.push(
          <button
            key={`${keyPrefix}-p-${idx}`}
            type="button"
            onClick={() =>
              isFile ? onSelectFile(matchedPath) : onSelectFolder(matchedPath)
            }
            className="inline rounded bg-accent/10 px-1 py-0.5 font-mono text-[11px] text-accent hover:bg-accent/20 hover:underline cursor-pointer text-left break-all"
            title={
              isFile
                ? `Move map to ${matchedPath}`
                : `Move map to folder ${matchedPath}`
            }
          >
            {matchedPath}
          </button>
        );
      } else {
        nodes.push(matchedPath);
      }

      lastIndex = matchStart + matchedPath.length;
      idx++;
    }

    if (lastIndex < clean.length) {
      const tail = clean.slice(lastIndex);
      nodes.push(
        insideCode ? (
          <code
            key={`${keyPrefix}-tail-c`}
            className="rounded bg-surface-subtle px-1 py-0.5 font-mono text-[11px] text-foreground border border-surface-border/60"
          >
            {tail}
          </code>
        ) : (
          <React.Fragment key={`${keyPrefix}-tail-t`}>{tail}</React.Fragment>
        )
      );
    }

    return nodes;
  };

  const renderInline = (text: string, keyPrefix: string): React.ReactNode[] => {
    const tokens = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
    const result: React.ReactNode[] = [];

    tokens.forEach((token, i) => {
      if (!token) return;
      if (token.startsWith("`") && token.endsWith("`") && token.length >= 2) {
        const inner = token.slice(1, -1);
        result.push(...renderPathAwareText(inner, `${keyPrefix}-ic-${i}`, true));
        return;
      }
      if (token.startsWith("**") && token.endsWith("**") && token.length >= 4) {
        const inner = token.slice(2, -2);
        result.push(
          <strong key={`${keyPrefix}-b-${i}`} className="font-semibold text-foreground">
            {renderPathAwareText(inner, `${keyPrefix}-bi-${i}`, false)}
          </strong>
        );
        return;
      }
      result.push(...renderPathAwareText(token, `${keyPrefix}-tx-${i}`, false));
    });

    return result;
  };

  return (
    <div className="space-y-2.5 font-sans text-xs leading-relaxed text-foreground/90 select-text">
      {blocks.map((block, idx) => {
        if (block.type === "list") {
          return (
            <ul key={`blk-${idx}`} className="list-disc pl-4 space-y-1.5">
              {block.items.map((item, itemIdx) => (
                <li key={`li-${idx}-${itemIdx}`}>
                  {renderInline(item, `li-${idx}-${itemIdx}`)}
                </li>
              ))}
            </ul>
          );
        }

        return (
          <p key={`blk-${idx}`}>
            {renderInline(block.text, `p-${idx}`)}
          </p>
        );
      })}
    </div>
  );
}
