import { parseArgs } from 'node:util';
import ts from 'typescript';

const packageNames = new Set(['acp-evals', 'acp-evals/scorers', 'acp-evals/testing']);
const modifiers = { scenario: ['only'], agent: ['only', 'each'], score: ['only'] };
const named = new Set(['score', 'defineScore', 'verify', 'defineVerifier', 'agent']);

/** Change only bindings whose uses establish which API they refer to. */
export function reviseApi({ source, checker, from, revision, change, refuse }) {
  const bindings = new Map();
  const replacements = new Map();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
    if (!statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const module = statement.moduleSpecifier.text;
    if (!packageNames.has(module)) continue;
    if (ts.isExportDeclaration(statement)) {
      refuse(statement, 'Indirect package export', 'Use a named package import at each call site.');
      continue;
    }
    if (statement.importClause?.isTypeOnly) continue;
    const names = statement.importClause?.namedBindings;
    if (!names || statement.importClause.name) {
      refuse(statement, 'Ambiguous package import', 'Use named or namespace imports.');
      continue;
    }
    const table = Object.entries(revision[module] ?? {});
    const renames = new Map(from === 'draft' ? table : table.map(([a, b]) => [b, a]));
    for (const specifier of ts.isNamespaceImport(names) ? [names] : names.elements) {
      bindings.set(checker.getSymbolAtLocation(specifier.name), {
        specifier,
        renames,
        operations: new Map(table)
      });
    }
  }

  function visit(node) {
    ts.forEachChild(node, visit);
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      const arg = node.arguments[0];
      if (!arg || !ts.isStringLiteralLike(arg) || packageNames.has(arg.text)) {
        refuse(node, 'Dynamic or CommonJS import', 'Bind the package with a static ES import.');
      }
    }
    if (!ts.isIdentifier(node)) return;
    const parent = node.parent;
    if (ts.isImportSpecifier(parent) || ts.isNamespaceImport(parent)) return;
    const symbol = ts.isShorthandPropertyAssignment(parent)
      ? checker.getShorthandAssignmentValueSymbol(parent)
      : checker.getSymbolAtLocation(node);
    const binding = bindings.get(symbol);
    if (!binding) return;
    const { specifier, renames, operations } = binding;
    const namespace = ts.isNamespaceImport(specifier);
    /** @type {ts.Node} */
    let access = node;
    let member;
    if (namespace) {
      if (!ts.isPropertyAccessExpression(parent) || parent.expression !== node) {
        refuse(
          node,
          'Computed or indirect package access',
          'Use a static namespace member, such as api.score().'
        );

        return;
      }
      access = parent;
      member = parent.name;
    }
    const name = namespace ? member.text : (specifier.propertyName ?? specifier.name).text;
    const next = renames.get(name);
    let operation = operations.get(name) ?? name;
    let receiver = access;
    let modifier;
    if (ts.isPropertyAccessExpression(access.parent) && access.parent.expression === access) {
      receiver = access.parent;
      modifier = access.parent.name.text;
    }
    const call = receiver.parent;
    if (
      !ts.isCallExpression(call) ||
      call.expression !== receiver ||
      call.questionDotToken ||
      call.arguments.some(ts.isSpreadElement)
    ) {
      refuse(
        access,
        `Indirect or dynamic use of ${name}`,
        'Call the imported function directly with explicit arguments.'
      );

      return;
    }

    // A one-argument selection survives both passes, even with an explicit draft source.
    const reference = name === 'score' && (modifier === 'only' || call.arguments.length === 1);
    if (reference) operation = 'score';
    else if (name === 'score' && from === 'v3' && !next) operation = 'defineScore';
    if (modifier && !modifiers[operation]?.includes(modifier)) {
      refuse(receiver, `Unknown ${name} modifier`, 'Use a documented focus or list form.');

      return;
    }
    if (modifier === 'each') {
      const ids = call.arguments[0];
      const declaration =
        ids && ts.isIdentifier(ids) ? checker.getSymbolAtLocation(ids)?.valueDeclaration : undefined;
      const values =
        declaration && ts.isVariableDeclaration(declaration) && declaration.parent.flags & ts.NodeFlags.Const
          ? declaration.initializer
          : ids;
      if (!values || !ts.isArrayLiteralExpression(values) || !values.elements.every(ts.isStringLiteralLike)) {
        refuse(ids ?? call, 'Computed agent IDs', 'Use a literal list of aliases or a local const array.');
      }
    }
    if (named.has(operation) && modifier !== 'each') {
      const id = call.arguments[0];
      if (!id || !ts.isStringLiteralLike(id)) {
        refuse(
          id ?? call,
          `Computed or missing ID in ${name}`,
          'Write a literal ID before migrating this call.'
        );

        return;
      }
      if ((operation === 'score' || operation === 'verify') && call.arguments.length !== 1) {
        refuse(
          call,
          `Ambiguous ${name} call`,
          'Check the source revision. Define a score with a scorer, select it with one ID.'
        );

        return;
      }
    }
    if (operation === 'defineScore' && ![2, 3].includes(call.arguments.length)) {
      refuse(call, 'Unknown score definition shape', 'Use a literal name, a scorer and optional policy.');
    }
    if (['scenario', 'defineScore'].includes(operation) && call.arguments.length === 3) {
      const options = call.arguments[operation === 'scenario' ? 1 : 2];
      if (ts.isObjectLiteralExpression(options)) {
        for (const prop of options.properties) {
          if (
            ts.isSpreadAssignment(prop) ||
            (prop.name && ts.isComputedPropertyName(prop.name)) ||
            (prop.name &&
              'text' in prop.name &&
              prop.name.text === 'id' &&
              (!ts.isPropertyAssignment(prop) || !ts.isStringLiteralLike(prop.initializer)))
          ) {
            refuse(prop, 'Computed ID in options', 'Use an explicit literal id.');
          }
        }
      }
    }
    if (!next) return;
    const target = reference && next === 'defineScore' ? name : next;
    if (namespace) {
      if (member.getText(source) !== name)
        refuse(member, 'Escaped namespace member', 'Spell the member name literally.');
      else if (target !== name) change(member, target, `Rename the ${name} namespace member`);

      return;
    }
    if (replacements.has(specifier) && replacements.get(specifier) !== target) {
      refuse(
        node,
        'One binding mixes definitions and references',
        'Import the constructor and selector under distinct aliases.'
      );
    }
    replacements.set(specifier, target);
  }
  ts.forEachChild(source, visit);

  for (const [specifier, target] of replacements) {
    const imported = specifier.propertyName ?? specifier.name;
    if (target === imported.text) continue;
    const local = specifier.name.text;
    const reason = `Rename ${imported.text} while retaining the local binding ${local}`;
    const canonical = specifier.getText(source) === `${imported.text} as ${local}`;
    if (
      !ts.isIdentifier(imported) ||
      imported.getText(source) !== imported.text ||
      (canonical && local === imported.text)
    ) {
      refuse(
        specifier,
        'Noncanonical import alias',
        'Use an identifier with a distinct alias for reversible edits.'
      );
    } else if (!specifier.propertyName) {
      change(specifier, `${target} as ${local}`, reason);
    } else if (target === local && canonical) {
      change(specifier, local, reason);
    } else {
      change(imported, target, reason);
    }
  }
}

// The source grammar needs option arity without importing or executing the CLI.
const stringOptions = [
  'agent',
  'condition',
  'repeat',
  'max-sessions',
  'state',
  'cwd',
  'since',
  'files-from',
  'from',
  'omit',
  'out',
  'copy',
  'source',
  'target',
  'format',
  'case'
];
const switches = [
  'live',
  'fresh',
  'verify',
  'verbose',
  'matrix',
  'ci',
  'changed',
  'preview',
  'write',
  'plan'
];

/** Migrate literal argv arrays. Preserve values, passthrough arguments and everything after --. */
export function reviseArguments({ source, from, revision, change, refuse }) {
  const expression = source.statements[0]?.expression;
  if (!expression || !ts.isArrayLiteralExpression(expression) || !expression.elements.length) {
    refuse(0, 'Expected command arguments', 'Pass a JSON array beginning with "acp-evals".');

    return;
  }
  const commands = ts.isArrayLiteralExpression(expression.elements[0]) ? expression.elements : [expression];
  const flags = new Map(Object.entries(revision.argv));
  const renames = from === 'draft' ? flags : new Map([...flags].map(([a, b]) => [b, a]));
  const wrapper = Object.keys(revision.binaries ?? {}).find(
    name => revision.binaries[name] === 'acpx-session'
  );
  /** @type {import('node:util').ParseArgsOptionsConfig} */
  const options = { help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'V' } };
  for (const name of stringOptions) options[name] = { type: 'string' };
  for (const name of switches) options[name] = { type: 'boolean' };
  for (const [alias, current] of flags) {
    if (alias.startsWith('--')) options[alias.slice(2)] = options[current.slice(2)];
  }

  for (const command of commands) {
    if (
      !ts.isArrayLiteralExpression(command) ||
      !command.elements.every(ts.isStringLiteral) ||
      !command.elements.length
    ) {
      refuse(
        command,
        'Ambiguous command',
        'Use an array of literal arguments beginning with the executable.'
      );
      continue;
    }
    const [binary, ...args] = command.elements;
    const values = args.map(arg => arg.text);
    if (wrapper && (binary.text === wrapper || binary.text === 'acpx-session')) {
      if (!values[0]?.trim() || values[0].startsWith('-') || !values.includes('--')) {
        refuse(command, 'Ambiguous session command', 'Use acpx-session HARNESS [options] -- [prompt].');
      } else if (binary.getText(source) !== JSON.stringify(binary.text)) {
        refuse(binary, 'Escaped executable name', 'Spell the executable literally.');
      } else {
        change(
          binary,
          JSON.stringify(from === 'draft' ? 'acpx-session' : wrapper),
          'Rename the session executable'
        );
      }
      continue;
    }
    if (binary.text !== 'acp-evals') {
      refuse(binary, 'Unknown executable', 'Use "acp-evals" as the first argument.');
      continue;
    }
    let tokens;
    try {
      tokens = parseArgs({ args: values, options, allowPositionals: true, tokens: true }).tokens;
    } catch (error) {
      if (!error.code?.startsWith('ERR_PARSE_ARGS_')) throw error;
      refuse(command, error.message, 'Check the option spelling and supply each required value.');
      continue;
    }

    const seen = new Set();
    let positional = false;
    for (const token of tokens) {
      if (token.kind === 'option-terminator') break;
      const arg = args[token.index];
      if (token.kind === 'positional') {
        if (positional) continue;
        positional = true;
      } else {
        const name = flags.get(token.rawName) ?? token.rawName;
        if (name === '--case') {
          refuse(
            arg,
            'A case ID can select additional trials as a substring filter',
            'Check the positional filter using --plan before replacing --case.'
          );
        }
        if (seen.has(name) && name !== '--omit')
          refuse(arg, 'Conflicting CLI flags', 'Choose one value for each selector.');
        seen.add(name);
      }
      const flag = token.kind === 'positional' ? token.value : token.rawName;
      const target = renames.get(flag);
      if (!target) continue;
      const raw = arg.getText(source);
      if (!raw.startsWith('"' + flag)) {
        refuse(arg, 'Escaped flag name', 'Spell the flag literally to retain its exact syntax.');
        continue;
      }
      change(arg, '"' + target + raw.slice(flag.length + 1), `Rename the ${flag} argument`);
    }
  }
}
