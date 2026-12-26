import ts from 'typescript';
import { registrationGroups } from './definitions.mjs';

/** Limit a config import only if every binding is used exclusively in a known registry slot. */
export function registrationImports(source, config) {
  const imports = source.statements.filter(ts.isImportDeclaration);
  const call = source.statements.find(ts.isExportAssignment)?.expression;
  if (!call || !ts.isCallExpression(call) || call.arguments.length !== 1) return;
  const [options] = call.arguments;
  if (!ts.isObjectLiteralExpression(options)) return;
  const factory = call.expression.getText(source);
  const recognized = imports.some(function packageImport(node) {
    if (node.moduleSpecifier.text !== 'acp-evals') return false;
    const bindings = node.importClause?.namedBindings;
    if (!bindings) return false;
    if (ts.isNamespaceImport(bindings)) return factory === bindings.name.text + '.defineConfig';

    return bindings.elements.some(
      item => (item.propertyName ?? item.name).text === 'defineConfig' && item.name.text === factory
    );
  });
  if (!recognized) return;

  const slots = new Map();
  const properties = new Set();
  for (const property of options.properties) {
    if (!property.name || !('text' in property.name)) return;
    const key = property.name.text;
    if (properties.has(key)) return;
    properties.add(key);
    if (key !== 'scores' && key !== 'verifiers') continue;
    const groups = config[key][registrationGroups];
    if (ts.isShorthandPropertyAssignment(property)) slots.set(property.name, groups.flat());
    if (!ts.isPropertyAssignment(property)) continue;
    const value = property.initializer;
    if (ts.isIdentifier(value) || ts.isPropertyAccessExpression(value)) slots.set(value, groups.flat());
    if (
      !ts.isArrayLiteralExpression(value) ||
      value.elements.length !== groups.length ||
      value.elements.some(ts.isSpreadElement)
    )
      continue;
    value.elements.forEach((element, index) => slots.set(element, groups[index]));
  }

  // A second use, even in a helper or a shadowed scope, keeps the dependency shared.
  const uses = new Map();
  function visit(node) {
    if (ts.isImportDeclaration(node)) return;
    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      if ((ts.isPropertyAssignment(parent) || ts.isPropertyAccessExpression(parent)) && parent.name === node)
        return;
      const slot = ts.isPropertyAccessExpression(parent) ? parent : node;
      if (!uses.has(node.text)) uses.set(node.text, []);
      uses.get(node.text).push(slots.get(slot));
    }
    ts.forEachChild(node, visit);
  }
  visit(source);

  const scoped = new Map();
  for (const node of imports) {
    const clause = node.importClause;
    if (!clause) continue;
    const names = clause.name ? [clause.name.text] : [];
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) names.push(...bindings.elements.map(item => item.name.text));
    else if (bindings) names.push(bindings.name.text);
    const entries = names.flatMap(name => uses.get(name) ?? [undefined]);
    if (entries.length && entries.every(Boolean)) scoped.set(node, entries.flat());
  }

  return scoped;
}
