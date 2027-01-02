import {
  Node as TsMorphNode,
  Project,
  SyntaxKind,
  type Expression,
  type Node,
  type ObjectLiteralExpression,
  type SourceFile,
} from 'ts-morph';
import type { EdgeKind } from './types';

export interface RawImport {
  sourceFile: string;
  specifier: string;
  kind: EdgeKind;
  line: number;
}

export interface RepositoryModuleExtraction {
  rawImports: RawImport[];
  commonJsExports: Map<string, string[]>;
}

function getLiteralStringText(node: Node | undefined): string | null {
  if (!node) return null;
  const kind = node.getKind();
  if (kind === SyntaxKind.StringLiteral) {
    return node.asKindOrThrow(SyntaxKind.StringLiteral).getLiteralText();
  }
  if (kind === SyntaxKind.NoSubstitutionTemplateLiteral) {
    return node
      .asKindOrThrow(SyntaxKind.NoSubstitutionTemplateLiteral)
      .getLiteralText();
  }
  return null;
}

function getPropertyNameText(nameNode: Node): string | null {
  const kind = nameNode.getKind();
  if (kind === SyntaxKind.Identifier || kind === SyntaxKind.NumericLiteral) {
    return nameNode.getText();
  }
  if (kind === SyntaxKind.ComputedPropertyName) {
    const inner = nameNode.asKindOrThrow(SyntaxKind.ComputedPropertyName).getExpression();
    return getLiteralStringText(inner);
  }
  return getLiteralStringText(nameNode);
}

function extractStaticObjectKeys(obj: ObjectLiteralExpression): string[] {
  const keys: string[] = [];
  for (const prop of obj.getProperties()) {
    const kind = prop.getKind();
    if (kind === SyntaxKind.ShorthandPropertyAssignment) {
      keys.push(prop.asKindOrThrow(SyntaxKind.ShorthandPropertyAssignment).getName());
    } else if (kind === SyntaxKind.PropertyAssignment) {
      const name = getPropertyNameText(
        prop.asKindOrThrow(SyntaxKind.PropertyAssignment).getNameNode()
      );
      if (name) keys.push(name);
    } else if (kind === SyntaxKind.MethodDeclaration) {
      const name = getPropertyNameText(
        prop.asKindOrThrow(SyntaxKind.MethodDeclaration).getNameNode()
      );
      if (name) keys.push(name);
    } else if (kind === SyntaxKind.GetAccessor) {
      const name = getPropertyNameText(
        prop.asKindOrThrow(SyntaxKind.GetAccessor).getNameNode()
      );
      if (name) keys.push(name);
    } else if (kind === SyntaxKind.SetAccessor) {
      const name = getPropertyNameText(
        prop.asKindOrThrow(SyntaxKind.SetAccessor).getNameNode()
      );
      if (name) keys.push(name);
    }
  }
  return keys;
}

function collectBindingIdentifiers(bindingName: Node, out: Set<string>): void {
  const kind = bindingName.getKind();
  if (kind === SyntaxKind.Identifier) {
    out.add(bindingName.getText());
    return;
  }
  if (kind === SyntaxKind.ObjectBindingPattern) {
    for (const el of bindingName.asKindOrThrow(SyntaxKind.ObjectBindingPattern).getElements()) {
      collectBindingIdentifiers(el.getNameNode(), out);
    }
    return;
  }
  if (kind === SyntaxKind.ArrayBindingPattern) {
    for (const el of bindingName.asKindOrThrow(SyntaxKind.ArrayBindingPattern).getElements()) {
      if (TsMorphNode.isBindingElement(el)) {
        collectBindingIdentifiers(el.getNameNode(), out);
      }
    }
  }
}

function scopeDeclaresName(scope: Node, name: string): boolean {
  if (
    TsMorphNode.isFunctionDeclaration(scope) ||
    TsMorphNode.isFunctionExpression(scope) ||
    TsMorphNode.isArrowFunction(scope) ||
    TsMorphNode.isMethodDeclaration(scope) ||
    TsMorphNode.isConstructorDeclaration(scope) ||
    TsMorphNode.isGetAccessorDeclaration(scope) ||
    TsMorphNode.isSetAccessorDeclaration(scope)
  ) {
    if (scope.getParameters().some((p) => {
      const names = new Set<string>();
      collectBindingIdentifiers(p.getNameNode(), names);
      return names.has(name);
    })) {
      return true;
    }
    if (
      (TsMorphNode.isFunctionDeclaration(scope) ||
        TsMorphNode.isFunctionExpression(scope)) &&
      scope.getName() === name
    ) {
      return true;
    }
  }

  if (TsMorphNode.isCatchClause(scope)) {
    const varDecl = scope.getVariableDeclaration();
    if (varDecl) {
      const names = new Set<string>();
      collectBindingIdentifiers(varDecl.getNameNode(), names);
      if (names.has(name)) return true;
    }
  }

  if (
    TsMorphNode.isForStatement(scope) ||
    TsMorphNode.isForInStatement(scope) ||
    TsMorphNode.isForOfStatement(scope)
  ) {
    const init = scope.getInitializer();
    if (init && TsMorphNode.isVariableDeclarationList(init)) {
      const names = new Set<string>();
      for (const decl of init.getDeclarations()) {
        collectBindingIdentifiers(decl.getNameNode(), names);
      }
      if (names.has(name)) return true;
    }
  }

  if (TsMorphNode.isSourceFile(scope) || TsMorphNode.isBlock(scope)) {
    for (const stmt of scope.getStatements()) {
      if (TsMorphNode.isVariableStatement(stmt)) {
        const names = new Set<string>();
        for (const decl of stmt.getDeclarations()) {
          collectBindingIdentifiers(decl.getNameNode(), names);
        }
        if (names.has(name)) return true;
      } else if (TsMorphNode.isFunctionDeclaration(stmt)) {
        if (stmt.getName() === name) return true;
      } else if (TsMorphNode.isClassDeclaration(stmt)) {
        if (stmt.getName() === name) return true;
      } else if (TsMorphNode.isImportDeclaration(stmt)) {
        const def = stmt.getDefaultImport();
        if (def && def.getText() === name) return true;
        const ns = stmt.getNamespaceImport();
        if (ns && ns.getText() === name) return true;
        if (
          stmt
            .getNamedImports()
            .some((ni) => (ni.getAliasNode()?.getText() ?? ni.getName()) === name)
        ) {
          return true;
        }
      }
    }
  }

  return false;
}

function isNameShadowed(node: Node, name: string): boolean {
  let current: Node | undefined = node.getParent();
  while (current) {
    if (scopeDeclaresName(current, name)) {
      return true;
    }
    current = current.getParent();
  }
  return false;
}

function isUnconditionalModuleLevel(node: Node): boolean {
  let current: Node | undefined = node.getParent();
  while (current) {
    const kind = current.getKind();
    if (kind === SyntaxKind.SourceFile) {
      return true;
    }
    if (
      kind === SyntaxKind.ExpressionStatement ||
      kind === SyntaxKind.ParenthesizedExpression ||
      kind === SyntaxKind.BinaryExpression
    ) {
      current = current.getParent();
      continue;
    }
    return false;
  }
  return false;
}

function isModuleExportsExpr(expr: Expression): boolean {
  const kind = expr.getKind();
  if (kind === SyntaxKind.PropertyAccessExpression) {
    const access = expr.asKindOrThrow(SyntaxKind.PropertyAccessExpression);
    const target = access.getExpression();
    return (
      target.getKind() === SyntaxKind.Identifier &&
      target.getText() === 'module' &&
      access.getName() === 'exports' &&
      !isNameShadowed(expr, 'module')
    );
  }
  if (kind === SyntaxKind.ElementAccessExpression) {
    const access = expr.asKindOrThrow(SyntaxKind.ElementAccessExpression);
    const target = access.getExpression();
    const argText = getLiteralStringText(access.getArgumentExpression());
    return (
      target.getKind() === SyntaxKind.Identifier &&
      target.getText() === 'module' &&
      argText === 'exports' &&
      !isNameShadowed(expr, 'module')
    );
  }
  return false;
}

function isPlainExportsExpr(expr: Expression): boolean {
  return (
    expr.getKind() === SyntaxKind.Identifier &&
    expr.getText() === 'exports' &&
    !isNameShadowed(expr, 'exports')
  );
}

/**
 * Reads exported symbol names from CommonJS patterns (`module.exports = ...`,
 * `module.exports.foo = ...`, `exports.foo = ...`, `Object.assign`, `Object.defineProperty`).
 */
export function extractCommonJsExportsFromSource(sourceFile: SourceFile): string[] {
  const exportedNames = new Set<string>();

  // Map top-level `const x = { ... }` so `module.exports = x` exposes object keys
  const topLevelObjectVars = new Map<string, ObjectLiteralExpression>();
  for (const stmt of sourceFile.getVariableStatements()) {
    for (const decl of stmt.getDeclarations()) {
      const init = decl.getInitializer();
      if (init && init.getKind() === SyntaxKind.ObjectLiteralExpression) {
        topLevelObjectVars.set(
          decl.getName(),
          init.asKindOrThrow(SyntaxKind.ObjectLiteralExpression)
        );
      }
    }
  }

  type ExportOp =
    | { pos: number; kind: 'binary'; node: ReturnType<SourceFile['getDescendantsOfKind']>[number] }
    | { pos: number; kind: 'call'; node: ReturnType<SourceFile['getDescendantsOfKind']>[number] };

  const ops: ExportOp[] = [];
  for (const binary of sourceFile.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
    if (binary.getOperatorToken().getKind() === SyntaxKind.EqualsToken) {
      ops.push({ pos: binary.getStart(), kind: 'binary', node: binary });
    }
  }
  for (const call of sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    ops.push({ pos: call.getStart(), kind: 'call', node: call });
  }
  ops.sort((a, b) => a.pos - b.pos);

  for (const op of ops) {
    if (op.kind === 'binary') {
      const binary = op.node.asKindOrThrow(SyntaxKind.BinaryExpression);
      const left = binary.getLeft();
      const right = binary.getRight();

      // Only record unconditional top-level assignments so control-flow branches cannot guess exports
      if (!isUnconditionalModuleLevel(binary)) {
        // If a conditional `module.exports = ...` appears, clear uncertain prior assumptions
        if (isModuleExportsExpr(left)) {
          exportedNames.clear();
        }
        continue;
      }

      // 1. `module.exports = ...` replaces previously collected export names
      if (isModuleExportsExpr(left)) {
        exportedNames.clear();
        if (right.getKind() === SyntaxKind.ObjectLiteralExpression) {
          for (const key of extractStaticObjectKeys(
            right.asKindOrThrow(SyntaxKind.ObjectLiteralExpression)
          )) {
            exportedNames.add(key);
          }
        } else if (
          right.getKind() === SyntaxKind.Identifier &&
          topLevelObjectVars.has(right.getText())
        ) {
          for (const key of extractStaticObjectKeys(
            topLevelObjectVars.get(right.getText())!
          )) {
            exportedNames.add(key);
          }
        } else {
          exportedNames.add('default');
        }
        continue;
      }

      // 2. `module.exports.foo = ...` or `exports.foo = ...`
      if (left.getKind() === SyntaxKind.PropertyAccessExpression) {
        const access = left.asKindOrThrow(SyntaxKind.PropertyAccessExpression);
        const target = access.getExpression();
        if (isModuleExportsExpr(target) || isPlainExportsExpr(target)) {
          exportedNames.add(access.getName());
        }
        continue;
      }

      // 3. `module.exports['foo'] = ...` or `exports['foo'] = ...`
      if (left.getKind() === SyntaxKind.ElementAccessExpression) {
        const access = left.asKindOrThrow(SyntaxKind.ElementAccessExpression);
        const target = access.getExpression();
        if (isModuleExportsExpr(target) || isPlainExportsExpr(target)) {
          const key = getLiteralStringText(access.getArgumentExpression());
          if (key) {
            exportedNames.add(key);
          }
        }
      }
      continue;
    }

    // 4. `Object.assign(exports|module.exports, { ... })` and `Object.defineProperty(...)`
    const call = op.node.asKindOrThrow(SyntaxKind.CallExpression);
    if (!isUnconditionalModuleLevel(call)) continue;

    const callee = call.getExpression();
    if (callee.getKind() !== SyntaxKind.PropertyAccessExpression) continue;
    const access = callee.asKindOrThrow(SyntaxKind.PropertyAccessExpression);
    if (access.getExpression().getText() !== 'Object') continue;

    const methodName = access.getName();
    const args = call.getArguments();
    if (args.length < 2) continue;

    const target = args[0] as Expression;
    if (!isModuleExportsExpr(target) && !isPlainExportsExpr(target)) continue;

    if (methodName === 'assign') {
      for (const srcArg of args.slice(1)) {
        if (srcArg.getKind() === SyntaxKind.ObjectLiteralExpression) {
          for (const key of extractStaticObjectKeys(
            srcArg.asKindOrThrow(SyntaxKind.ObjectLiteralExpression)
          )) {
            exportedNames.add(key);
          }
        } else if (
          srcArg.getKind() === SyntaxKind.Identifier &&
          topLevelObjectVars.has(srcArg.getText())
        ) {
          for (const key of extractStaticObjectKeys(
            topLevelObjectVars.get(srcArg.getText())!
          )) {
            exportedNames.add(key);
          }
        }
      }
    } else if (methodName === 'defineProperty') {
      const key = getLiteralStringText(args[1]);
      if (key) {
        exportedNames.add(key);
      }
    }
  }

  return Array.from(exportedNames);
}

/**
 * Extracts raw imports, re-exports, dynamic imports, and CommonJS require() calls
 * with literal string arguments from a TypeScript or JavaScript source file using ts-morph AST.
 */
export function extractImportsFromSource(
  sourceFile: SourceFile,
  relativePath: string
): RawImport[] {
  const rawImports: RawImport[] = [];

  // 1. Plain imports: import ... from '...'
  for (const importDecl of sourceFile.getImportDeclarations()) {
    const specifier = importDecl.getModuleSpecifierValue();
    if (specifier !== undefined) {
      rawImports.push({
        sourceFile: relativePath,
        specifier,
        kind: 'import',
        line: importDecl.getStartLineNumber(),
      });
    }
  }

  // 2. Re-exports: export ... from '...'
  for (const exportDecl of sourceFile.getExportDeclarations()) {
    const specifier = exportDecl.getModuleSpecifierValue();
    if (specifier !== undefined) {
      rawImports.push({
        sourceFile: relativePath,
        specifier,
        kind: 're-export',
        line: exportDecl.getStartLineNumber(),
      });
    }
  }

  // 3. Dynamic imports import('...') and CommonJS require('...') with literal string arguments
  const callExpressions = sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression);
  for (const call of callExpressions) {
    const expression = call.getExpression();
    const isImportKeyword =
      expression.getKind() === SyntaxKind.ImportKeyword ||
      expression.getText() === 'import';

    if (isImportKeyword) {
      const args = call.getArguments();
      if (args.length > 0 && args[0].getKind() === SyntaxKind.StringLiteral) {
        const stringLiteral = args[0].asKindOrThrow(SyntaxKind.StringLiteral);
        rawImports.push({
          sourceFile: relativePath,
          specifier: stringLiteral.getLiteralText(),
          kind: 'dynamic-import',
          line: call.getStartLineNumber(),
        });
      }
      continue;
    }

    if (
      expression.getKind() === SyntaxKind.Identifier &&
      expression.getText() === 'require' &&
      !isNameShadowed(expression, 'require')
    ) {
      const args = call.getArguments();
      if (args.length === 1) {
        const specifier = getLiteralStringText(args[0]);
        if (specifier !== null) {
          rawImports.push({
            sourceFile: relativePath,
            specifier,
            kind: 'import',
            line: call.getStartLineNumber(),
          });
        }
      }
    }
  }

  return rawImports;
}

/**
 * Parses all in-memory files once to extract raw imports/requires and CommonJS export names.
 */
export function extractRepositoryModules(
  fileContents: Map<string, string>
): RepositoryModuleExtraction {
  const project = new Project({
    useInMemoryFileSystem: true,
    compilerOptions: {
      allowJs: true,
    },
  });

  const rawImports: RawImport[] = [];
  const commonJsExports = new Map<string, string[]>();

  for (const [relativePath, content] of fileContents.entries()) {
    const sourceFile = project.createSourceFile(relativePath, content, {
      overwrite: true,
    });
    const fileImports = extractImportsFromSource(sourceFile, relativePath);
    for (const item of fileImports) {
      rawImports.push(item);
    }

    const cjsExports = extractCommonJsExportsFromSource(sourceFile);
    if (cjsExports.length > 0) {
      commonJsExports.set(relativePath, cjsExports);
    }
  }

  return { rawImports, commonJsExports };
}

/**
 * Parses all in-memory files and extracts their raw imports.
 */
export function extractRepositoryImports(
  fileContents: Map<string, string>
): RawImport[] {
  return extractRepositoryModules(fileContents).rawImports;
}
