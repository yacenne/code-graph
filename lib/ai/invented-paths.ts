export interface InventedPathCheckResult {
  passed: boolean;
  score: 0 | 1;
  checkedTokens: string[];
  inventedPaths: string[];
  shownPathsCount: number;
  summary: string;
}

const FILE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "mts",
  "cts",
  "json",
  "sql",
  "css",
  "scss",
  "sass",
  "less",
  "md",
  "mdx",
  "yaml",
  "yml",
  "toml",
  "html",
  "svg",
]);

const KNOWN_FRAMEWORK_NAMES = new Set([
  "next.js",
  "node.js",
  "react.js",
  "vue.js",
  "express.js",
  "nest.js",
  "nuxt.js",
  "svelte.js",
  "alpine.js",
  "three.js",
  "chart.js",
  "d3.js",
  "socket.io",
  "ember.js",
  "backbone.js",
]);

const KNOWN_CODE_EXPRESSIONS = new Set([
  "res.json",
  "req.json",
  "response.json",
  "nextresponse.json",
  "json.parse",
  "json.stringify",
  "process.env",
]);

const KNOWN_NON_PATH_SLASH_PAIRS = new Set([
  "in/out",
  "and/or",
  "true/false",
  "yes/no",
  "on/off",
  "get/post",
  "read/write",
  "client/server",
  "server/client",
  "fan-in/fan-out",
  "ts/js",
  "js/ts",
  "typescript/javascript",
  "javascript/typescript",
  "light/dark",
  "dark/light",
  "file/folder",
  "folder/file",
  "files/folders",
  "req/res",
  "request/response",
  "input/output",
  "inputs/outputs",
  "parent/child",
  "encode/decode",
  "serialize/deserialize",
  "application/json",
  "application/gzip",
  "application/octet-stream",
  "text/plain",
  "text/html",
  "text/css",
  "text/csv",
  "text/event-stream",
  "multipart/form-data",
]);

const KNOWN_EXTERNAL_PACKAGE_SUBPATHS = new Set([
  "next/server",
  "next/navigation",
  "next/headers",
  "next/link",
  "next/image",
  "next/cache",
  "next/script",
  "next/dynamic",
  "next/font",
  "next/font/google",
  "next/font/local",
  "react-dom/client",
  "react-dom/server",
  "react/jsx-runtime",
  "langsmith/traceable",
  "langsmith/wrappers/openai",
  "langsmith/evaluation",
]);

const KNOWN_PROSE_PATH_PREFIXES = [
  "./",
  "../",
  "@/",
  "src/",
  "lib/",
  "app/",
  "pages/",
  "components/",
  "scripts/",
  "packages/",
  "supabase/",
  "docs/",
  "evals/",
  "utils/",
  "services/",
  "models/",
  "routes/",
  "controllers/",
  "middleware/",
  "middlewares/",
  "hooks/",
  "config/",
  "configs/",
  "types/",
  "tests/",
  "test/",
  "__tests__/",
];

const PATH_TOKEN_CHARS_RE = /^[.@a-zA-Z0-9_[\]()~+-]+(?:\/[a-zA-Z0-9_.[\]()~+-]+)*$/;

export function normalizeRepoPathToken(raw: string): string {
  let cleaned = raw.trim();
  // Strip optional line suffix such as `lib/foo.ts:12` or `lib/foo.ts:12-20`
  cleaned = cleaned.replace(/:\d+(?:-\d+)?$/, "");
  // Normalize Windows separators
  cleaned = cleaned.replace(/\\/g, "/");
  // Strip trailing slash except for root "."
  if (cleaned.length > 1 && cleaned.endsWith("/")) {
    cleaned = cleaned.slice(0, -1);
  }
  return cleaned;
}

function stripOuterPunctuation(token: string): string {
  return token
    .replace(/^[`'"<(\[{,;:*]+/, "")
    .replace(/[`'".,;:!?*>\])}]+$/, (match) => {
      // Preserve closing `]` when it balances a `[id]` route segment in the token
      if (match.startsWith("]") && token.includes("[")) {
        return match.slice(1);
      }
      return "";
    });
}

function hasRepoExtension(token: string): boolean {
  const lower = token.toLowerCase();
  if (/^(?:.*\/)?\.env(?:\.[a-z0-9_-]+)?$/.test(lower)) {
    return true;
  }
  const lastSlash = lower.lastIndexOf("/");
  const baseName = lastSlash === -1 ? lower : lower.slice(lastSlash + 1);
  const dotIdx = baseName.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === baseName.length - 1) {
    return false;
  }
  const ext = baseName.slice(dotIdx + 1);
  return FILE_EXTENSIONS.has(ext);
}

function isExcludedNonRepoToken(token: string, hasSlash: boolean): boolean {
  const lower = token.toLowerCase();

  if (
    lower.startsWith("http://") ||
    lower.startsWith("https://") ||
    lower.startsWith("file://") ||
    lower.startsWith("node:")
  ) {
    return true;
  }

  if (KNOWN_NON_PATH_SLASH_PAIRS.has(lower)) {
    return true;
  }

  if (KNOWN_EXTERNAL_PACKAGE_SUBPATHS.has(lower)) {
    return true;
  }

  // All-caps HTTP verb combinations like GET/POST/PUT
  if (/^[A-Z]+(?:\/[A-Z]+)+$/.test(token)) {
    return true;
  }

  // Scoped npm package names like `@clerk/nextjs` or `@supabase/ssr` (not `@/` aliases)
  if (
    token.startsWith("@") &&
    !token.startsWith("@/") &&
    !hasRepoExtension(token)
  ) {
    return true;
  }

  if (!hasSlash) {
    if (KNOWN_FRAMEWORK_NAMES.has(lower)) {
      return true;
    }
    if (KNOWN_CODE_EXPRESSIONS.has(lower)) {
      return true;
    }
  }

  return false;
}

function classifyPathShapedToken(
  rawCandidate: string,
  fromBackticks: boolean,
  hadCallParens: boolean
): string | null {
  if (hadCallParens) {
    return null;
  }

  const candidate = normalizeRepoPathToken(rawCandidate);
  if (!candidate || candidate.length < 2) {
    return null;
  }

  // Reject whitespace or code/operator characters
  if (/[\s=<>|&?;{}]/.test(candidate)) {
    return null;
  }

  // Ignore trailing ellipsis
  if (candidate.endsWith("...")) {
    return null;
  }

  const hasSlash = candidate.includes("/");
  if (isExcludedNonRepoToken(candidate, hasSlash)) {
    return null;
  }

  if (!PATH_TOKEN_CHARS_RE.test(candidate)) {
    return null;
  }

  if (hasRepoExtension(candidate)) {
    return candidate;
  }

  if (!hasSlash) {
    return null;
  }

  // Slash-delimited path without a file extension (e.g. a folder path)
  if (fromBackticks) {
    return candidate;
  }

  const lower = candidate.toLowerCase();
  const slashCount = candidate.split("/").length - 1;
  if (
    slashCount >= 2 ||
    KNOWN_PROSE_PATH_PREFIXES.some((prefix) => lower.startsWith(prefix))
  ) {
    return candidate;
  }

  return null;
}

/**
 * Deterministically extracts every path-shaped token from an explanation.
 * Checks both backtick-wrapped spans and plain prose tokens.
 */
export function extractPathShapedTokens(explanation: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();

  const pushIfNew = (token: string | null) => {
    if (token && !seen.has(token)) {
      seen.add(token);
      found.push(token);
    }
  };

  // 1. Inspect backtick-wrapped inline code tokens first
  const backtickSegments = explanation.split(/(`[^`]+`)/g);
  for (const segment of backtickSegments) {
    if (segment.startsWith("`") && segment.endsWith("`") && segment.length >= 2) {
      const inner = segment.slice(1, -1).trim();
      if (!inner || /\s/.test(inner)) continue;
      const hadParens = /\([^)]*\)$/.test(inner);
      pushIfNew(classifyPathShapedToken(inner, true, hadParens));
      continue;
    }

    // 2. Inspect plain prose tokens outside backticks
    for (const rawWord of segment.split(/\s+/)) {
      if (!rawWord) continue;
      const hadCallParens = /[a-zA-Z0-9_]\([^)]*\)[.,;:!?]*$/.test(rawWord);
      const stripped = stripOuterPunctuation(rawWord);
      if (!stripped) continue;
      pushIfNew(classifyPathShapedToken(stripped, false, hadCallParens));
    }
  }

  return found;
}

/**
 * Deterministic set-membership check: every path-shaped token in `explanation`
 * must belong to the exact set of paths `shownPaths` that the model was shown.
 */
export function evaluateInventedPaths(
  explanation: string,
  shownPaths: Iterable<string>
): InventedPathCheckResult {
  const allowed = new Set<string>();
  for (const p of shownPaths) {
    const normalized = normalizeRepoPathToken(p);
    if (normalized) {
      allowed.add(normalized);
    }
  }

  const checkedTokens = extractPathShapedTokens(explanation);
  const inventedPaths = checkedTokens.filter((token) => !allowed.has(token));
  const passed = inventedPaths.length === 0;
  const score: 0 | 1 = passed ? 1 : 0;

  const summary = passed
    ? `Checked ${checkedTokens.length} path-shaped token(s) against ${allowed.size} shown path(s); 0 invented.`
    : `Flagged ${inventedPaths.length} path(s) not in the ${allowed.size} shown path(s): ${inventedPaths.join(", ")}`;

  return {
    passed,
    score,
    checkedTokens,
    inventedPaths,
    shownPathsCount: allowed.size,
    summary,
  };
}
