import * as fs from 'node:fs';
import * as path from 'node:path';
import { Project, SyntaxKind, type SourceFile } from 'ts-morph';
import type {
  AdapterAnalysisResult,
  AdapterContext,
  FrameworkAdapter,
} from '@/lib/parser/adapter';
import type { ExtractedRoute } from '@/lib/parser/types';
import {
  getBaseNameWithoutExtension,
  getFileName,
  hasAnyRootFile,
  isConfigFile,
  isTestFile,
  isTypeFile,
  normalizeRoutePath,
  readRootPackageJson,
} from './shared';

const NEXT_CONFIG_FILES = [
  'next.config.js',
  'next.config.mjs',
  'next.config.ts',
  'next.config.cjs',
  'next.config.mts',
];

const APP_ROUTER_SPECIAL_BASENAMES = new Set([
  'layout',
  'template',
  'loading',
  'error',
  'global-error',
  'not-found',
  'default',
  'opengraph-image',
  'twitter-image',
  'icon',
  'apple-icon',
  'sitemap',
  'robots',
  'manifest',
]);

const PAGES_ROUTER_SPECIAL_BASENAMES = new Set([
  '_app',
  '_document',
  '_error',
  '404',
  '500',
]);

const ROOT_FRAMEWORK_BASENAMES = new Set([
  'middleware',
  'proxy',
  'instrumentation',
  'instrumentation-client',
]);

const ROUTE_HANDLER_METHODS = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
] as const;

function detectAppRootPrefix(paths: readonly string[]): 'app/' | 'src/app/' | null {
  const hasAppFile = (prefix: string) =>
    paths.some(
      (p) =>
        p.startsWith(prefix) &&
        ['page', 'layout', 'route'].includes(getBaseNameWithoutExtension(p))
    );

  if (hasAppFile('app/')) return 'app/';
  if (hasAppFile('src/app/')) return 'src/app/';
  return null;
}

function detectPagesRootPrefix(paths: readonly string[]): 'pages/' | 'src/pages/' | null {
  if (paths.some((p) => p.startsWith('pages/'))) return 'pages/';
  if (paths.some((p) => p.startsWith('src/pages/'))) return 'src/pages/';
  return null;
}

function hasPrivateAppFolder(relativePath: string, appPrefix: string): boolean {
  const subPath = relativePath.slice(appPrefix.length);
  const parts = subPath.split('/');
  // Check folder segments (excluding the file name)
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i].startsWith('_')) {
      return true;
    }
  }
  return false;
}

/**
 * Inspects next.config.* for a static `pageExtensions` array.
 * Returns null if `pageExtensions` is not configured (use default extensions),
 * the literal extension strings when statically recoverable, or 'unrecoverable'
 * if configured dynamically so affected Pages Router routes are omitted.
 */
function extractConfiguredPageExtensions(
  repoPath: string
): string[] | 'unrecoverable' | null {
  for (const name of NEXT_CONFIG_FILES) {
    const fullPath = path.join(repoPath, name);
    if (!fs.existsSync(fullPath)) continue;

    let raw: string;
    try {
      raw = fs.readFileSync(fullPath, 'utf-8');
    } catch {
      return 'unrecoverable';
    }

    if (!raw.includes('pageExtensions')) {
      continue;
    }

    try {
      const proj = new Project({
        useInMemoryFileSystem: true,
        compilerOptions: { allowJs: true },
      });
      const sf = proj.createSourceFile(name, raw, { overwrite: true });
      const props = sf
        .getDescendantsOfKind(SyntaxKind.PropertyAssignment)
        .filter((p) => {
          const propName = p.getNameNode().getText().replace(/^['"]|['"]$/g, '');
          return propName === 'pageExtensions';
        });

      if (props.length === 0) {
        return 'unrecoverable';
      }
      if (props.length > 1) {
        return 'unrecoverable';
      }

      const init = props[0].getInitializer();
      if (!init || init.getKind() !== SyntaxKind.ArrayLiteralExpression) {
        return 'unrecoverable';
      }

      const elements = init.asKindOrThrow(SyntaxKind.ArrayLiteralExpression).getElements();
      const extensions: string[] = [];
      for (const el of elements) {
        const k = el.getKind();
        if (k === SyntaxKind.StringLiteral) {
          const val = el.asKindOrThrow(SyntaxKind.StringLiteral).getLiteralText().replace(/^\.+/, '');
          if (val) extensions.push(val);
        } else if (k === SyntaxKind.NoSubstitutionTemplateLiteral) {
          const val = el
            .asKindOrThrow(SyntaxKind.NoSubstitutionTemplateLiteral)
            .getLiteralText()
            .replace(/^\.+/, '');
          if (val) extensions.push(val);
        } else {
          return 'unrecoverable';
        }
      }

      return extensions.length > 0 ? extensions : 'unrecoverable';
    } catch {
      return 'unrecoverable';
    }
  }

  return null;
}

/**
 * Derives an App Router URL pattern from a relative path under appPrefix.
 * Returns null when the segment structure uses parallel slots (@slot) or
 * intercepting routes ((.)/(..)/(...)) whose URL requires slot resolution.
 */
function deriveAppRouterUrl(relativePath: string, appPrefix: string): string | null {
  const subPath = relativePath.slice(appPrefix.length);
  const parts = subPath.split('/');
  parts.pop(); // Remove page.* or route.*

  const urlSegments: string[] = [];
  for (const segment of parts) {
    if (!segment) continue;

    // Parallel slots (@modal) or intercepting routes ((.)foo, (..)foo, (...)foo)
    if (
      segment.startsWith('@') ||
      segment.startsWith('(.)') ||
      segment.startsWith('(..)') ||
      segment.startsWith('(...)')
    ) {
      return null;
    }

    // Route groups (auth), (v1.0), etc. are stripped from URLs
    if (/^\(.+\)$/.test(segment)) {
      continue;
    }

    urlSegments.push(segment);
  }

  return normalizeRoutePath(urlSegments);
}

const DEFAULT_PAGE_EXTENSIONS = ['tsx', 'ts', 'jsx', 'js'];

function stripConfiguredExtension(
  fileName: string,
  extensions: readonly string[]
): string | null {
  const sorted = [...extensions].sort((a, b) => b.length - a.length);
  for (const ext of sorted) {
    const suffix = `.${ext}`;
    if (fileName.endsWith(suffix) && fileName.length > suffix.length) {
      return fileName.slice(0, -suffix.length);
    }
  }
  return null;
}

function derivePagesRouterUrl(
  relativePath: string,
  pagesPrefix: string,
  configuredExtensions: string[] | 'unrecoverable' | null
): string | null {
  if (configuredExtensions === 'unrecoverable') {
    return null;
  }

  const subPath = relativePath.slice(pagesPrefix.length);
  if (subPath.startsWith('api/')) {
    return null;
  }

  const parts = subPath.split('/');
  const last = parts.pop();
  if (!last) return null;

  const activeExtensions = configuredExtensions ?? DEFAULT_PAGE_EXTENSIONS;
  const base = stripConfiguredExtension(last, activeExtensions);
  if (base === null) {
    return null;
  }
  if (PAGES_ROUTER_SPECIAL_BASENAMES.has(base)) {
    return null;
  }

  if (base !== 'index') {
    parts.push(base);
  }

  return normalizeRoutePath(parts);
}

function hasUseServerDirective(sourceFile: SourceFile): boolean {
  for (const stmt of sourceFile.getStatements()) {
    if (stmt.getKind() === SyntaxKind.ExpressionStatement) {
      const expr = stmt.asKindOrThrow(SyntaxKind.ExpressionStatement).getExpression();
      if (
        expr.getKind() === SyntaxKind.StringLiteral &&
        expr.asKindOrThrow(SyntaxKind.StringLiteral).getLiteralText() === 'use server'
      ) {
        return true;
      }
      continue;
    }
    break;
  }

  for (const block of sourceFile.getDescendantsOfKind(SyntaxKind.Block)) {
    const firstStmt = block.getStatements()[0];
    if (firstStmt && firstStmt.getKind() === SyntaxKind.ExpressionStatement) {
      const expr = firstStmt.asKindOrThrow(SyntaxKind.ExpressionStatement).getExpression();
      if (
        expr.getKind() === SyntaxKind.StringLiteral &&
        expr.asKindOrThrow(SyntaxKind.StringLiteral).getLiteralText() === 'use server'
      ) {
        return true;
      }
    }
  }

  return false;
}

function extractRouteHandlerMethods(
  sourceFile: SourceFile
): Array<{ method: string; line: number }> {
  const exported = sourceFile.getExportedDeclarations();
  const methods: Array<{ method: string; line: number }> = [];

  for (const method of ROUTE_HANDLER_METHODS) {
    const decls = exported.get(method);
    if (decls && decls.length > 0) {
      methods.push({
        method,
        line: decls[0].getStartLineNumber(),
      });
    }
  }

  return methods;
}

export const nextjsAdapter: FrameworkAdapter = {
  name: 'nextjs',

  matches(context: AdapterContext): boolean {
    const pkg = readRootPackageJson(context.repoPath);
    if (pkg && (Boolean(pkg.dependencies.next) || Boolean(pkg.devDependencies.next))) {
      return true;
    }

    if (hasAnyRootFile(context.repoPath, NEXT_CONFIG_FILES)) {
      return true;
    }

    const paths = context.files.map((f) => f.path);
    return paths.some(
      (p) =>
        p.startsWith('app/layout.') ||
        p.startsWith('src/app/layout.') ||
        p.startsWith('pages/_app.') ||
        p.startsWith('src/pages/_app.')
    );
  },

  classifyFile(relativePath: string, content?: string): string | undefined {
    const lower = relativePath.toLowerCase();
    const fileName = getFileName(lower);
    const baseName = getBaseNameWithoutExtension(lower);

    if (isTestFile(relativePath)) return 'tests';

    const inApp =
      (lower.startsWith('app/') && !hasPrivateAppFolder(lower, 'app/')) ||
      (lower.startsWith('src/app/') && !hasPrivateAppFolder(lower, 'src/app/'));
    const inPages = lower.startsWith('pages/') || lower.startsWith('src/pages/');

    if (inApp && baseName === 'page') return 'page-routes';
    if (inApp && baseName === 'route') return 'api-endpoints';
    if (inPages && (lower.startsWith('pages/api/') || lower.startsWith('src/pages/api/'))) {
      return 'api-endpoints';
    }
    if (inPages && !PAGES_ROUTER_SPECIAL_BASENAMES.has(baseName)) {
      return 'page-routes';
    }

    if (content && (content.includes("'use server'") || content.includes('"use server"'))) {
      return 'server-actions';
    }

    if (inApp && APP_ROUTER_SPECIAL_BASENAMES.has(baseName)) {
      return 'layouts-middleware';
    }
    if (inPages && PAGES_ROUTER_SPECIAL_BASENAMES.has(baseName)) {
      return 'layouts-middleware';
    }

    const segments = lower.split('/');
    const isRootOrSrc =
      segments.length === 1 || (segments.length === 2 && segments[0] === 'src');
    if (isRootOrSrc && ROOT_FRAMEWORK_BASENAMES.has(baseName)) {
      return 'layouts-middleware';
    }

    if (isConfigFile(relativePath) || fileName.startsWith('next.config.')) {
      return 'config';
    }
    if (isTypeFile(relativePath)) return 'types';

    if (
      lower.endsWith('.tsx') ||
      lower.endsWith('.jsx') ||
      lower.includes('/components/') ||
      lower.startsWith('components/')
    ) {
      return 'components';
    }

    return 'generic';
  },

  analyze(context: AdapterContext): AdapterAnalysisResult {
    const paths = context.files.map((f) => f.path);
    const appPrefix = detectAppRootPrefix(paths);
    const pagesPrefix = detectPagesRootPrefix(paths);
    const configuredPageExtensions = pagesPrefix
      ? extractConfiguredPageExtensions(context.repoPath)
      : null;

    const astProject = new Project({
      useInMemoryFileSystem: true,
      compilerOptions: { allowJs: true },
    });

    const roles: Record<string, string> = {};
    const routes: ExtractedRoute[] = [];
    const seenRouteKeys = new Set<string>();

    const pushRoute = (route: ExtractedRoute) => {
      const key = `${route.filePath}::${route.method}::${route.path}`;
      if (!seenRouteKeys.has(key)) {
        seenRouteKeys.add(key);
        routes.push(route);
      }
    };

    for (const file of context.files) {
      const rel = file.path;
      const lower = rel.toLowerCase();
      const baseName = getBaseNameWithoutExtension(lower);
      const content = context.fileContents.get(rel) ?? '';

      if (isTestFile(rel)) {
        roles[rel] = 'tests';
        continue;
      }

      // 1. App Router conventions (excluding underscore-prefixed private folders)
      if (appPrefix && rel.startsWith(appPrefix) && !hasPrivateAppFolder(rel, appPrefix)) {
        if (baseName === 'page') {
          roles[rel] = 'page-routes';
          const url = deriveAppRouterUrl(rel, appPrefix);
          if (url !== null) {
            pushRoute({ filePath: rel, method: 'GET', path: url, line: 1 });
          }
          continue;
        }

        if (baseName === 'route') {
          roles[rel] = 'api-endpoints';
          const url = deriveAppRouterUrl(rel, appPrefix);
          if (url !== null) {
            const sourceFile = astProject.createSourceFile(rel, content, {
              overwrite: true,
            });
            for (const entry of extractRouteHandlerMethods(sourceFile)) {
              pushRoute({
                filePath: rel,
                method: entry.method,
                path: url,
                line: entry.line,
              });
            }
          }
          continue;
        }

        if (APP_ROUTER_SPECIAL_BASENAMES.has(baseName)) {
          roles[rel] = 'layouts-middleware';
          continue;
        }
      }

      // 2. Pages Router conventions
      if (pagesPrefix && rel.startsWith(pagesPrefix)) {
        if (rel.startsWith(`${pagesPrefix}api/`)) {
          // Pages API handlers branch on req.method imperatively; method cannot be recovered statically
          roles[rel] = 'api-endpoints';
          continue;
        }

        if (PAGES_ROUTER_SPECIAL_BASENAMES.has(baseName)) {
          roles[rel] = 'layouts-middleware';
          continue;
        }

        const url = derivePagesRouterUrl(
          rel,
          pagesPrefix,
          configuredPageExtensions
        );
        if (url !== null) {
          roles[rel] = 'page-routes';
          pushRoute({ filePath: rel, method: 'GET', path: url, line: 1 });
        } else if (configuredPageExtensions === 'unrecoverable') {
          roles[rel] = isConfigFile(rel)
            ? 'config'
            : isTypeFile(rel)
            ? 'types'
            : 'generic';
        } else {
          // File under pages/ whose extension does not match configured pageExtensions
          roles[rel] = isTypeFile(rel) ? 'types' : 'generic';
        }
        continue;
      }

      // 3. Server actions ('use server' directive verified via AST)
      if (content.includes('use server')) {
        const sourceFile = astProject.createSourceFile(rel, content, {
          overwrite: true,
        });
        if (hasUseServerDirective(sourceFile)) {
          roles[rel] = 'server-actions';
          continue;
        }
      }

      // 4. Middleware / proxy / instrumentation at root or src/
      const segments = lower.split('/');
      const isRootOrSrc =
        segments.length === 1 || (segments.length === 2 && segments[0] === 'src');
      if (isRootOrSrc && ROOT_FRAMEWORK_BASENAMES.has(baseName)) {
        roles[rel] = 'layouts-middleware';
        continue;
      }

      // 5. Config, types, components, generic
      if (isConfigFile(rel) || getFileName(lower).startsWith('next.config.')) {
        roles[rel] = 'config';
      } else if (isTypeFile(rel)) {
        roles[rel] = 'types';
      } else if (
        lower.endsWith('.tsx') ||
        lower.endsWith('.jsx') ||
        lower.includes('/components/') ||
        lower.startsWith('components/')
      ) {
        roles[rel] = 'components';
      } else {
        roles[rel] = 'generic';
      }
    }

    routes.sort(
      (a, b) =>
        a.path.localeCompare(b.path) ||
        a.method.localeCompare(b.method) ||
        a.filePath.localeCompare(b.filePath)
    );

    return { roles, routes };
  },
};
