export const ALLOWED_AI_ROLES = [
  "service",
  "repository",
  "model",
  "util",
  "config",
  "component",
  "hook",
] as const;

export type AllowedAiRole = (typeof ALLOWED_AI_ROLES)[number];

const FORMATTING_RULES = [
  "Formatting rules (strict):",
  "- Use ONLY short paragraphs, **bold**, `inline code`, and `- ` bullet items.",
  "- NEVER use headings (#, ##, ###), code fences (```), numbered lists, or tables.",
  "- Whenever you name a repository file or folder, write its exact repository path inside single backticks (e.g. `lib/foo.ts`).",
  "- Never invent or guess file paths that were not given to you.",
  "- Describe what the code does; never grade, score, rate, or review code quality.",
].join("\n");

export function buildFileExplanationMessages(params: {
  filePath: string;
  framework: string;
  role: string;
  lines: number;
  fanIn: number;
  fanOut: number;
  dependencies: ReadonlyArray<{ path: string; role?: string }>;
  dependents: ReadonlyArray<{ path: string; role?: string }>;
  sourceCode: string;
  truncated: boolean;
}) {
  const depsList =
    params.dependencies.length > 0
      ? params.dependencies
          .map((d) => `- \`${d.path}\`${d.role ? ` (${d.role})` : ""}`)
          .join("\n")
      : "- (none)";

  const dependentsList =
    params.dependents.length > 0
      ? params.dependents
          .map((d) => `- \`${d.path}\`${d.role ? ` (${d.role})` : ""}`)
          .join("\n")
      : "- (none)";

  const system = [
    "You explain a single TypeScript or JavaScript source file inside a codebase dependency map.",
    "Base your explanation strictly on the file source and the exact real neighbours provided.",
    FORMATTING_RULES,
  ].join("\n\n");

  const user = [
    `Explain \`${params.filePath}\` in 2-3 short paragraphs (and an optional brief bullet list if helpful) describing what it does and how it fits between the files it imports and the files that import it.`,
    "",
    `Framework: ${params.framework} | Role: ${params.role} | Lines: ${params.lines} | Fan-in: ${params.fanIn} | Fan-out: ${params.fanOut}`,
    "",
    "Files it imports (outgoing dependencies):",
    depsList,
    "",
    "Files that import it (incoming dependents):",
    dependentsList,
    "",
    `Source code${params.truncated ? " (truncated)" : ""}:`,
    params.sourceCode,
  ].join("\n");

  return [
    { role: "system" as const, content: system },
    { role: "user" as const, content: user },
  ];
}

export function buildFolderExplanationMessages(params: {
  dir: string;
  label: string;
  framework: string;
  fileCount: number;
  fanIn: number;
  fanOut: number;
  files: ReadonlyArray<{
    path: string;
    role?: string;
    lines: number;
    fanIn: number;
    fanOut: number;
  }>;
  incomingSources: ReadonlyArray<{ source: string; target: string }>;
  outgoingTargets: ReadonlyArray<{ source: string; target: string }>;
  sampleSources: ReadonlyArray<{ path: string; snippet: string }>;
}) {
  const filesSummary = params.files
    .slice(0, 60)
    .map(
      (f) =>
        `- \`${f.path}\` (${f.role || "generic"}, ${f.lines}L, in:${f.fanIn}, out:${f.fanOut})`
    )
    .join("\n");

  const incomingSummary =
    params.incomingSources.length > 0
      ? params.incomingSources
          .slice(0, 35)
          .map((e) => `- \`${e.source}\` -> \`${e.target}\``)
          .join("\n")
      : "- (none)";

  const outgoingSummary =
    params.outgoingTargets.length > 0
      ? params.outgoingTargets
          .slice(0, 35)
          .map((e) => `- \`${e.source}\` -> \`${e.target}\``)
          .join("\n")
      : "- (none)";

  const snippetsBlock =
    params.sampleSources.length > 0
      ? params.sampleSources
          .map((s) => `File \`${s.path}\`:\n${s.snippet}`)
          .join("\n\n---\n\n")
      : "(no source snippets available)";

  const system = [
    "You explain a folded folder node in a codebase dependency map.",
    "Answer two questions about the folder as a whole: what lives inside it as a group, and why external files point at it (or what it depends on). Never summarize just a single file.",
    FORMATTING_RULES,
  ].join("\n\n");

  const user = [
    `Explain the folded folder \`${params.dir}\` (shown as \`${params.label}\`, ${params.fileCount} files, incoming edges: ${params.fanIn}, outgoing edges: ${params.fanOut}, framework: ${params.framework}).`,
    "",
    `Files inside (${params.files.length} total${params.files.length > 60 ? ", showing top 60" : ""}):`,
    filesSummary,
    "",
    "External files pointing into this folder:",
    incomingSummary,
    "",
    "External files this folder depends on:",
    outgoingSummary,
    "",
    "Representative source excerpts from the most-depended-on files in this folder:",
    snippetsBlock,
  ].join("\n");

  return [
    { role: "system" as const, content: system },
    { role: "user" as const, content: user },
  ];
}

export function buildClassifyRoleMessages(params: {
  filePath: string;
  framework: string;
  dependencies: readonly string[];
  dependents: readonly string[];
  sourceCode: string;
}) {
  const system = [
    "Classify a single TypeScript or JavaScript source file into ONE non-structural role.",
    `Allowed roles (choose exactly one): ${ALLOWED_AI_ROLES.join(", ")}.`,
    "NEVER answer with page, route, controller, middleware, or any structural/routable role.",
    'Respond with JSON only: {"role": "<one of the allowed roles>"}.',
  ].join("\n");

  const user = [
    `File: ${params.filePath}`,
    `Framework: ${params.framework}`,
    `Imports: ${params.dependencies.slice(0, 15).join(", ") || "(none)"}`,
    `Imported by: ${params.dependents.slice(0, 15).join(", ") || "(none)"}`,
    "",
    "Source code:",
    params.sourceCode.slice(0, 8000),
  ].join("\n");

  return [
    { role: "system" as const, content: system },
    { role: "user" as const, content: user },
  ];
}

/**
 * Normalizes model prose so only `- ` bullets, `**bold**`, and `` `inline code` `` survive,
 * ensuring no markdown headings (`#`), fenced code blocks (```), or stray markers appear.
 */
export function normalizeExplanationText(raw: string): string {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const cleanedLines: string[] = [];
  let inCodeFence = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence;
      continue;
    }

    if (inCodeFence) {
      if (trimmed.length > 0) {
        cleanedLines.push(`\`${trimmed.replace(/`/g, "")}\``);
      }
      continue;
    }

    // Convert accidental ATX headings (# Title) into bold lead-in lines
    const headingMatch = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const headingText = headingMatch[1].replace(/[*`#]/g, "").trim();
      if (headingText) {
        cleanedLines.push(`**${headingText}**`);
      }
      continue;
    }

    // Normalize `* item` or `• item` bullets to `- item`
    const bulletMatch = line.match(/^\s*(?:\*|\+|•)\s+(.+)$/);
    if (bulletMatch) {
      cleanedLines.push(`- ${bulletMatch[1]}`);
      continue;
    }

    // Remove stray single `#` tokens only outside inline code spans
    const segments = line.split(/(`[^`]+`)/g);
    cleanedLines.push(
      segments
        .map((seg) =>
          seg.startsWith("`") && seg.endsWith("`") && seg.length >= 2
            ? seg
            : seg.replace(/(^|\s)#+(?=\s|$)/g, "$1")
        )
        .join("")
    );
  }

  return cleanedLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
