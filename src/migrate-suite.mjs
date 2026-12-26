import { basename, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { resolveAgentCommand, resolveAgentArgv } from 'acpx/agent-registry';
import ts from 'typescript';
import { assertPath } from './snapshots.mjs';

const quote = JSON.stringify;

/** Convert a closed, declarative v2 suite. Never run a factory, grader or initializer. */
export function upgradeSuite({ source, checker, agents, cwd, dir, refuse, edits, report }) {
  const imports = new Map();
  const scenarios = new Map();
  const ids = new Set();
  const aliases = [];
  let suite;
  let reads = false;
  const stop = Symbol('unresolved suite');

  function unsupported(node, reason, action) {
    refuse(node ?? 0, reason, action);
    throw stop;
  }

  function imported(name) {
    if (ts.isPropertyAccessExpression(name)) {
      const owner = imports.get(checker.getSymbolAtLocation(name.expression));
      if (owner?.endsWith('.*')) return owner.slice(0, -1) + name.name.text;
    }

    return imports.get(checker.getSymbolAtLocation(name));
  }

  function declaration(node) {
    const seen = new Set();
    while (node && ts.isIdentifier(node)) {
      const symbol = ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node);
      const value = symbol?.valueDeclaration;
      if (
        !value ||
        !ts.isVariableDeclaration(value) ||
        !value.initializer ||
        seen.has(value) ||
        !(value.parent.flags & ts.NodeFlags.Const) ||
        !ts.isIdentifier(value.name)
      )
        break;
      seen.add(value);
      node = value.initializer;
    }

    return node;
  }

  function fields(input, allowed = undefined) {
    const object = declaration(input);
    if (!object || !ts.isObjectLiteralExpression(object)) {
      unsupported(input, 'Dynamic or missing suite data', 'Supply a literal object or local const.');
    }
    const result = Object.create(null);
    for (const prop of object.properties) {
      if (
        !(ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) ||
        !(ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))
      ) {
        unsupported(prop, 'Computed key, method or spread', 'List each field and check explicitly.');
      }
      const key = prop.name.text;
      if (key in result || key === '__proto__')
        unsupported(prop, 'Conflicting field', 'Give each field a unique, ordinary name.');
      if (allowed && !allowed.includes(key)) {
        unsupported(
          prop,
          `Unsupported v2 field: ${key}`,
          key === 'gates'
            ? 'Translate pass and allowed failures to condition-specific score policies.'
            : 'Review this setting and preserve its effects in the new config or scores.'
        );
      }
      const value = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name;
      if (allowed && ['cases', 'configurations', 'modes', 'turns', 'allowedTools'].includes(key)) {
        const node = declaration(value);
        if (!ts.isArrayLiteralExpression(node) || (key !== 'allowedTools' && !node.elements.length)) {
          unsupported(prop, 'Dynamic or missing ' + key, 'Supply a literal array of entries.');
        }
        result[key] = node.elements;
      } else if (allowed && ['repeats', 'timeoutMs'].includes(key)) {
        const node = declaration(value);
        if (!ts.isNumericLiteral(node) || !Number.isSafeInteger(+node.text) || +node.text < 1) {
          unsupported(prop, 'Dynamic repeat count or timeout', 'Use a positive integer literal.');
        }
        result[key] = +node.text;
      } else result[key] = value;
    }

    return result;
  }

  function literal(input, field) {
    const node = field === 'id' ? input : declaration(input);
    if (!node || !ts.isStringLiteralLike(node) || !node.text.trim()) {
      unsupported(input, `Missing or computed ${field}`, `Supply a nonempty string literal for ${field}.`);
    }

    return node.text;
  }

  function workspacePath(node, path) {
    try {
      return assertPath(path);
    } catch (error) {
      unsupported(node, error.message, 'Supply a relative POSIX path inside the trial workspace.');
    }
  }

  function entryPath(input) {
    const node = declaration(input);
    if (
      node &&
      ts.isCallExpression(node) &&
      imported(node.expression) === 'node:path.join' &&
      node.arguments.length === 2 &&
      node.arguments[0].getText(source) === 'import.meta.dirname'
    ) {
      return join(dir, literal(node.arguments[1], 'source path'));
    }

    return resolve(cwd, literal(node, 'source path'));
  }

  try {
    function inspectInitializer(node) {
      if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return;
      if (
        (ts.isCallExpression(node) && imported(node.expression) !== 'node:path.join') ||
        ts.isNewExpression(node) ||
        ts.isBinaryExpression(node) ||
        ts.isPostfixUnaryExpression(node) ||
        ts.isPrefixUnaryExpression(node) ||
        ts.isTaggedTemplateExpression(node) ||
        ts.isDeleteExpression(node)
      ) {
        unsupported(
          node,
          'Executable or computed v2 setup',
          'Extract fixed case inputs. Review all side effects and generated IDs.'
        );
      }
      ts.forEachChild(node, inspectInitializer);
    }

    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        const name = statement.moduleSpecifier.text;
        const clause = statement.importClause;
        if (!['node:assert/strict', 'node:assert', 'node:fs', 'node:path'].includes(name) || !clause) {
          unsupported(
            statement,
            `Unknown import ${name}`,
            'Review the dependency and inline any static case inputs. Port custom helpers to v3 evidence.'
          );
        }
        if (clause.name) imports.set(checker.getSymbolAtLocation(clause.name), name + '.*');
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings))
          imports.set(checker.getSymbolAtLocation(bindings.name), name + '.*');
        if (bindings && ts.isNamedImports(bindings)) {
          for (const item of bindings.elements)
            imports.set(
              checker.getSymbolAtLocation(item.name),
              name + '.' + (item.propertyName ?? item.name).text
            );
        }
        continue;
      }
      if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) {
        unsupported(
          statement,
          'Factory, wrapper or executable setup',
          'Extract export const suite = { cases, configurations } with fixed inputs.'
        );
      }
      ts.forEachChild(statement, inspectInitializer);
      for (const item of statement.declarationList.declarations) {
        if (
          ts.isIdentifier(item.name) &&
          item.name.text === 'suite' &&
          statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)
        )
          suite = item.initializer;
      }
    }
    if (!suite) unsupported(0, 'No static named suite export', 'Supply an export const suite entry.');
    const data = fields(suite, ['id', 'cases', 'configurations', 'repeats']);
    literal(data.id, 'id');
    if (!data.cases || !data.configurations)
      unsupported(suite, 'Missing suite fields', 'List cases and configurations explicitly.');
    for (const item of data.configurations) {
      const spec = fields(item, ['id', 'harness', 'model', 'agentCommand', 'timeoutMs', 'allowedTools']);
      const id = literal(spec.id, 'id');
      const harness = literal(spec.harness, 'harness');
      if (!spec.agentCommand && !resolveAgentArgv(harness)) {
        unsupported(
          spec.harness,
          'Unknown ACP launch configuration',
          'Specify the exact v2 agentCommand for this harness.'
        );
      }
      const agent = {
        harness,
        model: literal(spec.model, 'model'),
        command: spec.agentCommand ? literal(spec.agentCommand, 'agentCommand') : resolveAgentCommand(harness)
      };
      if (spec.timeoutMs) agent.timeoutMs = spec.timeoutMs;
      if (spec.allowedTools) agent.allowedTools = spec.allowedTools.map(tool => literal(tool, 'tool name'));
      if (
        aliases.includes(id) ||
        id === '__proto__' ||
        (agents.has(id) && !isDeepStrictEqual(agent, agents.get(id)))
      ) {
        unsupported(
          spec.id,
          `Conflicting configuration: ${id}`,
          'Assign each distinct target its own alias.'
        );
      }
      aliases.push(id);
      agents.set(id, agent);
      edits.push(
        report(
          item,
          `Move target ${id} to config`,
          `Verify ${harness} / ${agent.model} with command ${agent.command}.`
        )
      );
    }
    for (const item of data.cases) {
      const entry = fields(item, [
        'id',
        'prompt',
        'turns',
        'instructions',
        'fixtures',
        'modes',
        'repeats',
        'checks'
      ]);
      const id = literal(entry.id, 'id');
      if (ids.has(id)) unsupported(entry.id, 'Duplicate case ID', 'Use a distinct ID for each scenario.');
      ids.add(id);
      if (!entry.instructions)
        unsupported(
          item,
          'Agent-only case',
          'Use a project instruction or skill suite and explicitly review the absent control.'
        );
      const instruction = fields(entry.instructions, ['source', 'destination', 'kind']);
      const destination = literal(instruction.destination, 'destination');
      const sourcePath = entryPath(instruction.source);
      if (instruction.kind && !['agents-md', 'skill'].includes(literal(instruction.kind, 'kind')))
        unsupported(instruction.kind, 'Unknown instruction kind', 'Use agents-md or skill.');
      const skill = instruction.kind
        ? literal(instruction.kind, 'kind') === 'skill'
        : destination.startsWith('.agents/skills/');
      if (
        destination !== (skill ? '.agents/skills/' + basename(sourcePath) : 'AGENTS.md') ||
        (!skill && basename(sourcePath) !== destination)
      ) {
        unsupported(
          instruction.destination,
          'Instruction installation path would change',
          'Match the skill directory to .agents/skills/<name> or supply an AGENTS.md source and destination.'
        );
      }
      const path = relative(dir, skill ? join(sourcePath, 'SKILL.md') : sourcePath);
      const modes = skill ? ['absent', 'explicit', 'discovery'] : ['absent', 'present'];
      const selected = entry.modes ? entry.modes.map(mode => literal(mode, 'mode')) : modes;
      const conditions = modes.filter(mode => selected.includes(mode));
      if (conditions.length !== selected.length)
        unsupported(
          entry.modes,
          'Invalid or duplicate mode',
          'Check the applicable conditions for this instruction type.'
        );
      const repeats = entry.repeats ?? data.repeats;
      const options = { id, conditions, repeats: repeats ?? 1 };
      if (entry.fixtures) {
        options.fixtures = Object.fromEntries(
          Object.entries(fields(entry.fixtures)).map(([target, value]) => [
            workspacePath(value, target),
            relative(dir, entryPath(value))
          ])
        );
      }
      if (entry.turns && entry.prompt)
        unsupported(entry.turns, 'Both prompt and turns', 'Choose one input form.');
      const prompt = entry.turns
        ? entry.turns.map(turn => literal(fields(turn, ['prompt']).prompt, 'prompt'))
        : literal(entry.prompt, 'prompt');
      const checks = [];
      for (const [label, value] of Object.entries(fields(entry.checks))) {
        const fn = declaration(value);
        if (!label.trim() || label.trim() !== label)
          unsupported(fn, 'Invalid score label', 'Remove leading and trailing whitespace.');
        const reason = `Custom check "${label}" needs review`;
        const action =
          'Return an explicit verdict. Use readText for snapshots, activity for routing and a registered verifier for processes.';
        if (
          !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) ||
          fn.parameters.length !== 1 ||
          fn.asteriskToken
        )
          unsupported(fn, reason, action);
        const parameter = fn.parameters[0];
        if (
          !ts.isObjectBindingPattern(parameter.name) ||
          parameter.name.elements.length !== 1 ||
          parameter.initializer
        )
          unsupported(parameter, reason, action);
        const binding = parameter.name.elements[0];
        if (!ts.isIdentifier(binding.name) || binding.initializer || binding.dotDotDotToken)
          unsupported(binding, reason, action);
        const evidence = (binding.propertyName ?? binding.name).text;
        const argument = checker.getSymbolAtLocation(binding.name);
        let call = fn.body;
        if (ts.isBlock(call) && call.statements.length === 1 && ts.isExpressionStatement(call.statements[0]))
          call = call.statements[0].expression;
        if (
          !ts.isCallExpression(call) ||
          !['node:assert/strict.equal', 'node:assert/strict.strictEqual', 'node:assert.strictEqual'].includes(
            imported(call.expression)
          ) ||
          ![2, 3].includes(call.arguments.length)
        ) {
          unsupported(call, reason, action);
        }
        if (ts.isOptionalChain(call)) unsupported(call, reason, action);
        let [actual, expected, message] = call.arguments;
        if (ts.isOptionalChain(actual)) unsupported(actual, reason, action);
        if (!ts.isStringLiteralLike(expected) || (message && !ts.isStringLiteralLike(message)))
          unsupported(
            call,
            reason,
            'Review equality semantics and preserve the expected value and diagnostic explicitly.'
          );
        let suffix = '';
        if (
          ts.isCallExpression(actual) &&
          ts.isPropertyAccessExpression(actual.expression) &&
          actual.expression.name.text === 'trim' &&
          !actual.arguments.length
        ) {
          suffix = '.trim()';
          actual = actual.expression.expression;
        }
        let body;
        if (evidence === 'turns' && ts.isPropertyAccessExpression(actual) && actual.name.text === 'reply') {
          const turn = actual.expression;
          if (
            ts.isElementAccessExpression(turn) &&
            checker.getSymbolAtLocation(turn.expression) === argument &&
            ts.isNumericLiteral(turn.argumentExpression)
          ) {
            body = `const actual = turns[${turn.argumentExpression.text}].reply${suffix};`;
          } else if (
            ts.isCallExpression(turn) &&
            ts.isPropertyAccessExpression(turn.expression) &&
            checker.getSymbolAtLocation(turn.expression.expression) === argument &&
            turn.expression.name.text === 'at' &&
            turn.arguments.length === 1 &&
            turn.arguments[0].getText(source) === '-1'
          ) {
            body = `const actual = turns.at(-1).reply${suffix};`;
          }
        }
        if (
          evidence === 'workspace' &&
          ts.isCallExpression(actual) &&
          imported(actual.expression) === 'node:fs.readFileSync' &&
          actual.arguments.length === 2
        ) {
          const [path, encoding] = actual.arguments;
          if (
            ts.isCallExpression(path) &&
            imported(path.expression) === 'node:path.join' &&
            path.arguments.length === 2 &&
            checker.getSymbolAtLocation(path.arguments[0]) === argument &&
            ts.isStringLiteralLike(path.arguments[1]) &&
            ts.isStringLiteralLike(encoding) &&
            ['utf8', 'utf-8'].includes(encoding.text)
          ) {
            reads = true;
            body = `const file = await readText(workspace, ${quote(workspacePath(path.arguments[1], path.arguments[1].text))});
        if (file.status === 'unavailable') return { status: 'unverified', reason: file.message };
        if (file.status !== 'ok') throw new Error(file.message);
        const actual = file.value${suffix};`;
          }
        }
        if (!body) unsupported(actual, reason, action);
        checks.push(`defineScore(${quote(label)}, ${evidence === 'workspace' ? 'async ' : ''}({ ${evidence} }) => {
        ${body}
        const expected = ${quote(expected.text)};
        ${message ? 'if (actual === expected) return true;\n        ' : ''}return { pass: ${message ? 'false' : 'actual === expected'}, actual, expected${message ? ', message: ' + quote(message.text) : ''} };
      })`);
        edits.push(
          report(
            call,
            `Preserve strict text equality for "${label}"`,
            'Return the verdict explicitly. Compare good and broken fixtures offline.'
          )
        );
      }
      if (!checks.length)
        unsupported(entry.checks, 'No named checks', 'Supply the required checks before migrating.');
      const key = `${skill ? 'skill' : 'instructions'}(${quote(path)}`;
      if (!scenarios.has(key)) scenarios.set(key, []);
      scenarios.get(key).push(`scenario(${quote(prompt)}, ${quote(options)}, [
    agent.each(${quote(aliases)}, [
      ${checks.join(',\n      ')}
    ])
  ])`);
      edits.push(
        report(
          item,
          `Expand ${id} with v2 defaults`,
          `Set conditions ${conditions.join(', ')} and repeats ${options.repeats} for ${aliases.length} targets.`
        )
      );
    }
    const suites = [...scenarios].map(([key, rows]) => `${key}, [\n  ${rows.join(',\n  ')}\n])`);
    const used = [
      ...new Set([...scenarios.keys()].map(key => key.split('(')[0])),
      'scenario',
      'agent',
      'defineScore'
    ];
    if (reads) used.push('readText');
    const comments = [];
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, source.text);
    for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
      if ([ts.SyntaxKind.SingleLineCommentTrivia, ts.SyntaxKind.MultiLineCommentTrivia].includes(kind))
        comments.push(scanner.getTokenText() + '\n');
    }

    return `${comments.join('')}import { ${used.join(', ')} } from 'acp-evals';\n\nexport default ${suites.length === 1 ? suites[0] : '[\n' + suites.join(',\n') + '\n]'};\n`;
  } catch (error) {
    if (error !== stop) throw error;
  }
}
