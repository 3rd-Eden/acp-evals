import { basename, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const readers = new Set(['readFile', 'readFileSync', 'createReadStream', 'open', 'openSync']);

/** Trace Node filesystem bindings in one revision, without resolving or executing other modules. */
export function dataReads(source, imports, cwd, hidden, result) {
  const options = { allowJs: true, noResolve: true, noLib: true, types: [], target: ts.ScriptTarget.Latest };
  const host = ts.createCompilerHost(options);
  const path = source.fileName;
  host.getSourceFile = name => (name === path ? source : undefined);
  const checker = ts.createProgram([path], options, host).getTypeChecker();
  const references = new Map();
  const dynamic = `dynamic file read in ${path}`;

  function index(node) {
    if (ts.isIdentifier(node)) {
      let symbol = checker.getSymbolAtLocation(node);
      if (ts.isShorthandPropertyAssignment(node.parent))
        symbol = checker.getShorthandAssignmentValueSymbol(node.parent);
      if (ts.isExportSpecifier(node.parent))
        symbol = checker.getExportSpecifierLocalTargetSymbol(node.parent);
      if (!symbol) return;
      if (!references.has(symbol)) references.set(symbol, []);
      references.get(symbol).push(node);
    }
    ts.forEachChild(node, index);
  }
  index(source);

  function location(node, visited = new Set()) {
    if (!node || visited.has(node)) return;
    visited.add(node);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isIdentifier(node)) {
      const binding = checker.getSymbolAtLocation(node)?.valueDeclaration;
      if (binding && ts.isVariableDeclaration(binding) && binding.parent.flags & ts.NodeFlags.Const)
        return location(binding.initializer, visited);

      return;
    }
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node))
      return location(node.expression, visited);
    if (
      !ts.isNewExpression(node) ||
      !ts.isIdentifier(node.expression) ||
      node.expression.text !== 'URL' ||
      checker.getSymbolAtLocation(node.expression)
    )
      return;
    const [input, base] = node.arguments ?? [];
    const literal = location(input, visited);
    if (typeof literal !== 'string' || base?.getText(source) !== 'import.meta.url') return;
    const moduleURL = pathToFileURL(join(cwd, hidden ? basename(path) : path));
    try {
      return { file: fileURLToPath(new URL(literal, moduleURL)) };
    } catch {
      // A conditional or historical read can contain an unusable file URL.
      return;
    }
  }

  const seen = new Set();
  function follow(node, member = 'default') {
    if (seen.has(node)) return;
    seen.add(node);
    const parent = node.parent;
    if (member === 'default' || member === 'promises') {
      if (ts.isPropertyAccessExpression(parent) && parent.expression === node)
        return follow(parent, parent.name.text);
      if (ts.isElementAccessExpression(parent) && ts.isStringLiteralLike(parent.argumentExpression))
        return follow(parent, parent.argumentExpression.text);
    } else if (!readers.has(member)) return;
    else if (ts.isCallExpression(parent) && parent.expression === node) {
      const input = location(parent.arguments[0]);
      // Strings use the process working directory, even when --cwd locates another project.
      if (input === undefined) result.fallback.push(dynamic);
      else if (hidden && typeof input === 'string') result.workingFiles.add(input);
      else {
        const file = typeof input === 'string' ? resolve(input) : input.file;
        result.data.add(relative(cwd, file).split(sep).join('/'));
      }

      return;
    }

    if (ts.isVariableDeclaration(parent) && parent.initializer === node) {
      if (ts.getCombinedModifierFlags(parent) & ts.ModifierFlags.Export) result.fallback.push(dynamic);
      if (ts.isIdentifier(parent.name)) return bind(parent.name, member);
      if (ts.isObjectBindingPattern(parent.name)) {
        for (const item of parent.name.elements) {
          const key = item.propertyName ?? item.name;
          if (!ts.isIdentifier(item.name) || !('text' in key) || item.dotDotDotToken)
            result.fallback.push(dynamic);
          else bind(item.name, key.text);
        }

        return;
      }
    }
    if (ts.isAwaitExpression(parent) || ts.isParenthesizedExpression(parent)) return follow(parent, member);
    result.fallback.push(dynamic);
  }

  function bind(name, member = 'default') {
    const symbol = checker.getSymbolAtLocation(name);
    for (const ref of references.get(symbol) ?? []) if (ref !== name) follow(ref, member);
  }
  for (const node of imports) {
    if (ts.isCallExpression(node)) follow(node);
    else if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (!clause || clause.isTypeOnly) continue;
      if (clause.name) bind(clause.name);
      const names = clause.namedBindings;
      if (!names) continue;
      if (ts.isNamespaceImport(names)) bind(names.name);
      else for (const item of names.elements) bind(item.name, (item.propertyName ?? item.name).text);
    } else result.fallback.push(`indirect filesystem export in ${path}`);
  }
}
