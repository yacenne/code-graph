import { Project, SyntaxKind, type Expression, type SourceFile } from 'ts-morph';
import type {
  AdapterAnalysisResult,
  AdapterContext,
  FrameworkAdapter,
} from '@/lib/parser/adapter';
import type { ExtractedRoute } from '@/lib/parser/types';
import {
  getFileName,
  hasAnyRootFile,
  isConfigFile,
  isTestFile,
  isTypeFile,
  normalizeRoutePath,
  readRootPackageJson,
} from './shared';

const NEST_HTTP_DECORATORS: Record<string, string> = {
  Get: 'GET',
  Post: 'POST',
  Put: 'PUT',
  Patch: 'PATCH',
  Delete: 'DELETE',
  Options: 'OPTIONS',
  Head: 'HEAD',
  All: 'ALL',
};

const REQUEST_METHOD_ENUM_VALUES: Record<string, string> = {
  GET: 'GET',
  POST: 'POST',
  PUT: 'PUT',
  PATCH: 'PATCH',
  DELETE: 'DELETE',
  OPTIONS: 'OPTIONS',
  HEAD: 'HEAD',
  ALL: 'ALL',
};

/**
 * Extracts literal string path(s) from an AST argument node.
 * Returns null if any segment depends on a variable, call, or template interpolation.
 */
function extractLiteralPaths(expr: Expression | undefined): string[] | null {
  if (!expr) {
    return [''];
  }

  const kind = expr.getKind();
  if (kind === SyntaxKind.StringLiteral) {
    return [expr.asKindOrThrow(SyntaxKind.StringLiteral).getLiteralText()];
  }
  if (kind === SyntaxKind.NoSubstitutionTemplateLiteral) {
    return [
      expr.asKindOrThrow(SyntaxKind.NoSubstitutionTemplateLiteral).getLiteralText(),
    ];
  }
  if (kind === SyntaxKind.ArrayLiteralExpression) {
    const arr = expr.asKindOrThrow(SyntaxKind.ArrayLiteralExpression);
    const values: string[] = [];
    for (const el of arr.getElements()) {
      const elKind = el.getKind();
      if (elKind === SyntaxKind.StringLiteral) {
        values.push(el.asKindOrThrow(SyntaxKind.StringLiteral).getLiteralText());
      } else if (elKind === SyntaxKind.NoSubstitutionTemplateLiteral) {
        values.push(
          el.asKindOrThrow(SyntaxKind.NoSubstitutionTemplateLiteral).getLiteralText()
        );
      } else {
        return null;
      }
    }
    return values.length > 0 ? values : [''];
  }

  return null;
}

function extractControllerPaths(args: readonly Expression[]): string[] | null {
  if (args.length === 0) {
    return [''];
  }
  if (args.length > 1) {
    return null;
  }

  const arg = args[0];
  if (arg.getKind() === SyntaxKind.ObjectLiteralExpression) {
    const obj = arg.asKindOrThrow(SyntaxKind.ObjectLiteralExpression);
    // Exact-or-absent: omit routes when spread properties could override options
    if (obj.getProperties().some((p) => p.getKind() === SyntaxKind.SpreadAssignment)) {
      return null;
    }
    const pathProp = obj.getProperty('path');
    if (!pathProp) {
      return [''];
    }
    if (pathProp.getKind() === SyntaxKind.PropertyAssignment) {
      const init = pathProp
        .asKindOrThrow(SyntaxKind.PropertyAssignment)
        .getInitializer();
      return extractLiteralPaths(init);
    }
    return null;
  }

  return extractLiteralPaths(arg);
}

function resolveNestDecoratorImports(sourceFile: SourceFile): Map<string, string> {
  // Maps local identifier -> canonical Nest decorator name from @nestjs/common
  const localToNestName = new Map<string, string>();
  const conflictingImports = new Set<string>();
  let sawNestCommonImport = false;

  for (const decl of sourceFile.getImportDeclarations()) {
    if (decl.getModuleSpecifierValue() === '@nestjs/common') {
      sawNestCommonImport = true;
      for (const named of decl.getNamedImports()) {
        const importedName = named.getName();
        const alias = named.getAliasNode()?.getText() ?? importedName;
        localToNestName.set(alias, importedName);
      }
    } else {
      const defaultImport = decl.getDefaultImport();
      if (defaultImport) conflictingImports.add(defaultImport.getText());
      const nsImport = decl.getNamespaceImport();
      if (nsImport) conflictingImports.add(nsImport.getText());
      for (const named of decl.getNamedImports()) {
        const localName = named.getAliasNode()?.getText() ?? named.getName();
        conflictingImports.add(localName);
      }
    }
  }

  if (!sawNestCommonImport) {
    // Allow standard names only if not imported from a conflicting module
    if (!conflictingImports.has('Controller')) {
      localToNestName.set('Controller', 'Controller');
    }
    for (const dec of Object.keys(NEST_HTTP_DECORATORS)) {
      if (!conflictingImports.has(dec)) {
        localToNestName.set(dec, dec);
      }
    }
    if (!conflictingImports.has('RequestMapping')) {
      localToNestName.set('RequestMapping', 'RequestMapping');
    }
  }

  return localToNestName;
}

function extractRequestMapping(
  args: readonly Expression[]
): { method: string; paths: string[] } | null {
  if (args.length !== 1) return null;
  const arg = args[0];
  if (arg.getKind() !== SyntaxKind.ObjectLiteralExpression) return null;

  const obj = arg.asKindOrThrow(SyntaxKind.ObjectLiteralExpression);
  // Exact-or-absent: omit routes when spread properties could override method or path
  if (obj.getProperties().some((p) => p.getKind() === SyntaxKind.SpreadAssignment)) {
    return null;
  }
  const methodProp = obj.getProperty('method');
  if (!methodProp || methodProp.getKind() !== SyntaxKind.PropertyAssignment) {
    return null;
  }

  const methodInit = methodProp
    .asKindOrThrow(SyntaxKind.PropertyAssignment)
    .getInitializer();
  if (!methodInit || methodInit.getKind() !== SyntaxKind.PropertyAccessExpression) {
    return null;
  }

  const access = methodInit.asKindOrThrow(SyntaxKind.PropertyAccessExpression);
  if (access.getExpression().getText() !== 'RequestMethod') {
    return null;
  }

  const resolvedMethod = REQUEST_METHOD_ENUM_VALUES[access.getName()];
  if (!resolvedMethod) return null;

  const pathProp = obj.getProperty('path');
  let paths: string[] | null = [''];
  if (pathProp) {
    if (pathProp.getKind() !== SyntaxKind.PropertyAssignment) return null;
    const pathInit = pathProp
      .asKindOrThrow(SyntaxKind.PropertyAssignment)
      .getInitializer();
    paths = extractLiteralPaths(pathInit);
  }

  if (!paths) return null;
  return { method: resolvedMethod, paths };
}

function extractNestRoutesFromSource(
  sourceFile: SourceFile,
  relativePath: string
): ExtractedRoute[] {
  const localToNestName = resolveNestDecoratorImports(sourceFile);
  const extracted: ExtractedRoute[] = [];

  for (const cls of sourceFile.getClasses()) {
    const controllerDecorator = cls
      .getDecorators()
      .find((d) => localToNestName.get(d.getName()) === 'Controller');

    if (!controllerDecorator) {
      continue;
    }

    const controllerPrefixes = extractControllerPaths(
      controllerDecorator.getArguments() as Expression[]
    );
    // If controller prefix cannot be statically recovered, emit no routes for it
    if (!controllerPrefixes) {
      continue;
    }

    for (const method of cls.getMethods()) {
      for (const dec of method.getDecorators()) {
        const canonicalName = localToNestName.get(dec.getName());
        if (!canonicalName) continue;

        if (canonicalName === 'RequestMapping') {
          const parsed = extractRequestMapping(dec.getArguments() as Expression[]);
          if (!parsed) continue;

          for (const prefix of controllerPrefixes) {
            for (const subPath of parsed.paths) {
              extracted.push({
                filePath: relativePath,
                method: parsed.method,
                path: normalizeRoutePath([prefix, subPath]),
                line: method.getStartLineNumber(),
              });
            }
          }
          continue;
        }

        const httpMethod = NEST_HTTP_DECORATORS[canonicalName];
        if (!httpMethod) continue;

        const args = dec.getArguments() as Expression[];
        if (args.length > 1) continue;

        const methodPaths =
          args.length === 0 ? [''] : extractLiteralPaths(args[0]);
        if (!methodPaths) continue;

        for (const prefix of controllerPrefixes) {
          for (const subPath of methodPaths) {
            extracted.push({
              filePath: relativePath,
              method: httpMethod,
              path: normalizeRoutePath([prefix, subPath]),
              line: method.getStartLineNumber(),
            });
          }
        }
      }
    }
  }

  return extracted;
}

function classifyNestFileSuffix(relativePath: string): string {
  const lower = relativePath.toLowerCase();
  const fileName = getFileName(lower);

  if (isTestFile(relativePath)) return 'tests';

  if (/\.controller\.[cm]?[jt]s$/.test(lower)) return 'controllers';
  if (/\.service\.[cm]?[jt]s$/.test(lower)) return 'services';
  if (/\.module\.[cm]?[jt]s$/.test(lower)) return 'modules';
  if (/\.(entity|schema|model)\.[cm]?[jt]s$/.test(lower)) return 'entities';
  if (/\.dto\.[cm]?[jt]s$/.test(lower)) return 'dtos';
  if (
    /\.(guard|middleware|interceptor|pipe|filter|strategy)\.[cm]?[jt]s$/.test(
      lower
    )
  ) {
    return 'middleware-guards';
  }
  if (/^(src\/)?main\.[cm]?[jt]s$/.test(lower) || isConfigFile(relativePath)) {
    return 'entry';
  }
  if (isTypeFile(relativePath) || fileName.endsWith('.interface.ts')) {
    return 'types';
  }

  return 'generic';
}

export const nestjsAdapter: FrameworkAdapter = {
  name: 'nestjs',

  matches(context: AdapterContext): boolean {
    const pkg = readRootPackageJson(context.repoPath);
    if (
      pkg &&
      (Boolean(pkg.dependencies['@nestjs/core']) ||
        Boolean(pkg.dependencies['@nestjs/common']) ||
        Boolean(pkg.devDependencies['@nestjs/core']) ||
        Boolean(pkg.devDependencies['@nestjs/common']))
    ) {
      return true;
    }

    if (hasAnyRootFile(context.repoPath, ['nest-cli.json'])) {
      return true;
    }

    const paths = context.files.map((f) => f.path.toLowerCase());
    const hasController = paths.some((p) => /\.controller\.[cm]?[jt]s$/.test(p));
    const hasModule = paths.some((p) => /\.module\.[cm]?[jt]s$/.test(p));
    return hasController && hasModule;
  },

  classifyFile(relativePath: string): string | undefined {
    return classifyNestFileSuffix(relativePath);
  },

  analyze(context: AdapterContext): AdapterAnalysisResult {
    const astProject = new Project({
      useInMemoryFileSystem: true,
      compilerOptions: { allowJs: true },
    });

    const roles: Record<string, string> = {};
    const routes: ExtractedRoute[] = [];
    const seenRouteKeys = new Set<string>();

    for (const file of context.files) {
      const role = classifyNestFileSuffix(file.path);
      roles[file.path] = role;

      if (role !== 'tests') {
        const content = context.fileContents.get(file.path) ?? '';
        if (
          role === 'controllers' ||
          content.includes('@Controller') ||
          content.includes('@nestjs/common')
        ) {
          const sourceFile = astProject.createSourceFile(file.path, content, {
            overwrite: true,
          });
          for (const route of extractNestRoutesFromSource(sourceFile, file.path)) {
            const key = `${route.filePath}::${route.method}::${route.path}`;
            if (!seenRouteKeys.has(key)) {
              seenRouteKeys.add(key);
              routes.push(route);
            }
          }
        }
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
