import { isDeepStrictEqual } from 'node:util';
import Table from 'cli-table3';
import { Help } from 'commander';
import { changes } from './snapshots.mjs';

function count(n, label) {
  return `${n} ${label}${n === 1 ? '' : 's'}`;
}

// Repeats contribute at most one observation each, regardless of the number of rules.
function coverage(rows, separator = '\n') {
  if (!rows.length) return '—';
  const totals = new Map();
  for (const { status } of rows) totals.set(status, (totals.get(status) ?? 0) + 1);
  const passed = totals.get('passed') ?? 0;
  const graded = passed + (totals.get('failed') ?? 0);
  const parts = graded ? [`${passed}/${graded}`] : [];
  for (const [status, n] of totals) {
    if (status !== 'passed' && status !== 'failed') parts.push(`${n} ${status}`);
  }

  return parts.join(separator);
}

/** Render a trusted project's selection with separate trial coverage, requirements and measured costs. */
export function render(report, options) {
  const { trials, summary, plan, diagnostics, partial } = report;
  const lines = diagnostics.filter(item => !item.startsWith('Explicit filters '));
  if (!trials.length) lines.push('No affected trials.');
  const identity = trial => JSON.stringify([trial.agent.id, trial.agent.model, trial.agent.settings]);
  const agents = new Map();
  for (const trial of trials) {
    const { id, settings } = trial.agent;
    agents.set(identity(trial), settings.reasoning ? `${id}@${settings.reasoning}` : id);
  }
  // With a single target the comparison is across conditions. A plan must still
  // show the exact staged inputs and prompts under each condition.
  const byCondition = agents.size === 1 && !plan && !options.verbose;
  const groups = Map.groupBy(trials, trial =>
    JSON.stringify([trial.suite, trial.scenario.id, byCondition ? null : trial.condition])
  );

  for (const group of groups.values()) {
    const { suite, scenario, condition, prompts, staged, agent } = group[0];
    const title = scenario.prompt.trim().replace(/\s+/gu, ' ');
    const preview = title.length > 72 ? title.slice(0, 69) + '…' : title;
    const name = /^[a-f0-9]{16}$/.test(scenario.id) ? preview : scenario.id;
    const compareConditions = byCondition && group.some(trial => trial.condition !== condition);
    const columns = Map.groupBy(group, compareConditions ? trial => trial.condition : identity);
    const labels = compareConditions ? new Map(Array.from(columns.keys(), key => [key, key])) : agents;
    const heading = [suite, name];
    if (!compareConditions) heading.push(condition);
    if (byCondition) {
      heading.push(agents.get(identity(group[0])));
      if (agent.model && agent.model !== agent.id && agent.model.length <= 18) heading.push(agent.model);
    }
    lines.push('', heading.join(' · '));
    if (plan || options.verbose) {
      for (const [index, prompt] of prompts.entries())
        lines.push(`  Prompt ${index + 1} · ${JSON.stringify(prompt)}`);
      lines.push('  Staged · ' + (staged.map(entry => entry.path).join(', ') || 'none'));
    }
    const reasons = new Set(group.flatMap(trial => trial.reasons));
    for (const item of reasons) if (!diagnostics.includes(item)) lines.push(`  ${item}`);

    if (options.matrix) {
      const scores = new Map();
      const checks = new Map();
      for (const trial of group) {
        const name = compareConditions ? trial.condition : identity(trial);
        if (!checks.has(name)) checks.set(name, []);
        for (const score of trial.scores) {
          if (!scores.has(score.id)) scores.set(score.id, { label: score.label, results: new Map() });
          const { results } = scores.get(score.id);
          if (!results.has(name)) results.set(name, []);
          const outcome = score.status === 'planned' ? trial : score;
          results.get(name).push(outcome);
          if (!score.policy.reportOnly) checks.get(name).push(outcome);
        }
      }
      // Three 16-column targets and a 27-column score leave five cells for borders.
      const keys = [...labels.keys()];
      for (let start = 0; start < keys.length; start += 3) {
        const ids = keys.slice(start, start + 3);
        const width = ids.length === 3 ? 27 : 40;
        const table = new Table({
          head: ['Score', ...ids.map(id => labels.get(id))],
          colWidths: [width, ...ids.map(() => 16)],
          wordWrap: true,
          wrapOnWordBoundary: false,
          style: { head: [], border: [], compact: true }
        });
        for (const { label, results } of scores.values()) {
          const wrapOnWordBoundary = label.split(/\s+/u).every(word => word.length <= width - 2);
          table.push([
            { content: label, wrapOnWordBoundary },
            ...ids.map(id => coverage(results.get(id) ?? []))
          ]);
        }
        if (group.some(trial => trial.source)) {
          table.push(['Checks', ...ids.map(id => coverage(checks.get(id) ?? []))]);
        }
        table.push(['Trials', ...ids.map(id => coverage(columns.get(id) ?? []))]);
        if (group.some(trial => trial.usage?.toolCalls?.value != null)) {
          table.push([
            'Tool calls',
            ...ids.map(
              id =>
                columns
                  .get(id)
                  ?.map(trial => trial.usage?.toolCalls?.value ?? 'unknown')
                  .join(', ') ?? '—'
            )
          ]);
        }
        lines.push(table.toString());
      }
    }
    for (const [id, rows] of columns) {
      const name = labels.get(id);
      if (rows.length > 1 && !options.matrix) lines.push(`  ${name} · trials · ${coverage(rows, ' · ')}`);
      for (const trial of rows) {
        const { status, scores, reason, repeat, attempt, history, recordingId, usage } = trial;
        if (
          options.matrix &&
          !options.verbose &&
          history.length <= 1 &&
          status === 'passed' &&
          scores.every(item => item.status === 'passed')
        )
          continue;
        const passed = scores.filter(item => item.status === 'passed').length;
        const graded = passed + scores.filter(item => item.status === 'failed').length;
        const details = [status];
        if (rows.length > 1 || repeat !== 1) details.push(`repeat ${repeat}`);
        if (attempt > 1 || history.length > 1) details.push(`attempt ${attempt ?? 'pending'}`);
        if (scores.some(item => item.status === 'planned') || plan)
          details.push(count(scores.length, 'score'));
        else if (graded) details.push(`${passed}/${graded} checks`);
        if (usage?.toolCalls?.value != null) details.push(count(usage.toolCalls.value, 'tool call'));
        if (reason && !scores.some(item => [item.message, item.reason, item.label].includes(reason)))
          details.push(reason);
        const prefix = byCondition && !compareConditions ? '' : name.padEnd(compareConditions ? 9 : 0) + '  ';
        lines.push(`  ${prefix}${details.join(' · ')}`);
        if (plan && !options.matrix && !options.verbose && trial === rows[0] && scores.length) {
          lines.push('    ' + scores.map(score => score.label).join(' · '));
        }

        for (const item of trial.verifiers) {
          if (options.verbose || !['ready', 'verified'].includes(item.status)) {
            lines.push('    ' + [item.id, item.status, item.reason].filter(Boolean).join(' · '));
          }
        }
        for (const score of scores) {
          if (!options.verbose && ['planned', 'passed'].includes(score.status)) continue;
          const title = [score.status, score.label];
          if (score.id !== score.label) title.push(score.id);
          if (score.policy.file) title.push(score.policy.file);
          lines.push('    ' + title.join(' · '));
          const fields = [];
          if (score.message || score.reason) fields.push(score.message ?? score.reason);
          if (score.value !== undefined) fields.push(`${score.value} ${score.unit ?? ''}`.trim());
          if (score.policy.min !== undefined) fields.push(`min ${score.policy.min}`);
          if (score.policy.max !== undefined) fields.push(`max ${score.policy.max}`);
          if (score.expected !== undefined) fields.push('expected ' + JSON.stringify(score.expected));
          if (score.actual !== undefined) fields.push('received ' + JSON.stringify(score.actual));
          if (score.lines?.length) fields.push('evidence lines ' + score.lines.join(', '));
          if (fields.length) lines.push('      ' + fields.join(' · '));
        }
        if (options.verbose) {
          lines.push(`    ${trial.id}`, `    ${trial.key}`);
          lines.push(`    ${trial.agent.harness} · activation ${trial.activation ?? 'unknown'}`);
          lines.push(`    requested ${trial.agent.model ?? 'unknown'}`);
          lines.push(`    confirmed ${trial.agent.confirmedModel ?? 'unknown'}`);
        }
        if (options.verbose || history.length > 1) {
          for (const item of history) {
            const selected = item.selected && item.key === trial.key;
            lines.push(
              '    ' +
                [
                  item.id,
                  `attempt ${item.attempt}`,
                  item.status,
                  item.reason,
                  selected && 'selected for replay',
                  item.key !== trial.key && 'different inputs'
                ]
                  .filter(Boolean)
                  .join(' · ')
            );
          }
        } else if (recordingId && status !== 'passed' && !plan) lines.push(`    recording ${recordingId}`);
      }
    }
  }

  lines.push('');
  if (options.matrix && trials.length) lines.push('Passed/graded · — not selected');
  if (plan || summary.missing) {
    lines.push(
      `Plan · ${count(summary.sessions, 'session')} · ${count(summary.prompts, 'prompt')} · ${count(summary.verifications, 'verification')}` +
        (options.from ? ' · read-only bundle' : ` · ${count(report.budget.remaining, 'session')} available`)
    );
    if (summary.sessions && !options.from) lines.push('New session costs unknown.');
  }
  const costs = Object.entries(summary.costs).map(([unit, cost]) => `${cost} ${unit}`);
  if (summary.unknownCosts) costs.push(`${summary.unknownCosts} unknown`);
  if (costs.length) lines.push('Historical cost · ' + costs.join(' · '));
  if (!plan) {
    const totals = [count(summary.replayed, 'recording') + ' replayed', count(summary.live, 'live session')];
    if (summary.joined) totals.push(`${summary.joined} joined`);
    if (summary.live)
      totals.push(
        count(summary.livePrompts, 'live prompt') + (summary.unknownLivePrompts ? ' + unknown' : '')
      );
    if (summary.verified) totals.push(count(summary.verified, 'verification'));
    lines.push(totals.join(' · '));
  }
  if (report.focused) lines.push('Remove .only to restore the full selection.');
  if ((report.budget.blocked || (summary.missing && !plan)) && !options.from)
    lines.push('Check --plan. Narrow the selection with --agent, --condition or --repeat.');
  if (options.filter || options.agent || options.condition || options.repeat) {
    const filters = [
      options.filter && `match ${JSON.stringify(options.filter)}`,
      options.agent && `agent ${options.agent}`,
      options.condition && `condition ${options.condition}`,
      options.repeat && `repeat ${options.repeat}`
    ];
    lines.push('Selection · ' + filters.filter(Boolean).join(' · '));
  }
  if (partial)
    lines.push(
      `Partial coverage · ${count(trials.length, 'trial')} selected · ${report.excluded.length} excluded`
    );

  const help = new Help();

  return lines
    .map(function formatLine(line) {
      if (line.length <= 80 || line.startsWith('┌')) return line;
      const indent = ' '.repeat(line.length - line.trimStart().length + 2);

      return help.boxWrap(line, 80 - indent.length).replaceAll('\n', '\n' + indent);
    })
    .join('\n')
    .trim();
}

/** Show latest saved grades alongside input identity. Never regrade or combine unrelated observations. */
export function compare(before, after) {
  const data = { matched: [], unmatched: [] };
  const lines = ['Saved evidence · latest recorded grades'];
  const [left, right] = [before, after].map(function index(source) {
    const grades = new Map();
    for (const { recordingId, grade } of source.grades) grades.set(recordingId, grade);
    const trials = new Map();
    for (const record of source.recordings) {
      const { id, trialId, condition, key, repeat, attempt, instructionRevision, agent, evidence } = record;
      const group = JSON.stringify([trialId, record.suite, record.scenario.id, condition, repeat]);
      const row = {
        recordingId: id,
        trialId,
        condition,
        key,
        attempt,
        repeat,
        instructionRevision,
        agent,
        confirmedModel: evidence.confirmedModel,
        usage: evidence.usage,
        grade: grades.get(id) ?? null
      };
      if (!trials.has(group)) trials.set(group, []);
      trials.get(group).push({ row, record });
    }

    return trials;
  });
  for (const key of new Set([...left.keys(), ...right.keys()])) {
    const first = (left.get(key) ?? []).map(item => item.row);
    const second = (right.get(key) ?? []).map(item => item.row);
    const a = first[0],
      b = second[0];
    lines.push('', (a ?? b).trialId);
    if (first.length === 1 && second.length === 1) {
      const differences = [];
      for (const field of new Set([...Object.keys(a.agent), ...Object.keys(b.agent)])) {
        if (!isDeepStrictEqual(a.agent[field], b.agent[field])) differences.push('agent.' + field);
      }
      if (a.confirmedModel !== b.confirmedModel) differences.push('confirmed model');
      const matched = !differences.length;
      const previous = left.get(key)[0].record;
      const next = right.get(key)[0].record;
      if (!isDeepStrictEqual(previous.prompts, next.prompts)) differences.push('prompts');
      for (const { kind, path } of changes(previous.original, next.original))
        differences.push(`staged ${path} (${kind})`);
      if (a.key !== b.key && !differences.length) differences.push('command or other trial settings');
      const sameInputs = a.key === b.key && !differences.length;
      if (a.instructionRevision !== b.instructionRevision) differences.push('instruction revision');
      if (matched) {
        data.matched.push({ before: a, after: b, sameInputs, differences });
        lines.push(sameInputs ? '  same inputs' : '  changed inputs');
      } else {
        data.unmatched.push({ before: first, after: second, differences });
        lines.push('  unmatched · different agent settings');
      }
      if (differences.length) lines.push('  Changed · ' + differences.join(', '));
    } else {
      data.unmatched.push({ before: first, after: second });
      lines.push('  unmatched · no unique trial on both sides');
    }
    for (const [side, rows] of [
      ['before', first],
      ['after', second]
    ]) {
      for (const row of rows) {
        const { recordingId, attempt, grade, usage, agent } = row;
        const fields = [
          side,
          agent.id,
          agent.model !== agent.id && agent.model,
          agent.settings.reasoning,
          recordingId,
          `attempt ${attempt}`,
          JSON.stringify(grade?.status ?? 'unknown')
        ];
        if (usage.toolCalls?.value != null) fields.push(count(usage.toolCalls.value, 'tool call'));
        fields.push(`input ${row.key.slice(0, 12)}`);
        lines.push('  ' + fields.filter(Boolean).join(' · '));
        if (!Array.isArray(grade?.scores)) continue;
        for (const score of grade.scores) {
          lines.push(`    ${JSON.stringify(score?.id)} · ${JSON.stringify(score?.status)}`);
        }
      }
    }
  }

  return { data, lines };
}
