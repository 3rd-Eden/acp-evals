import { callsFromEvents } from 'sumo/transcript/acp';

/** Keep per-turn evidence within the matched response, even if a tool reports a late result. */
export function recordedTurns(transcript) {
  return transcript.turns.map(function turnEvidence(turn) {
    const end = turn.exchange.responseLine;
    const events = [];
    const chunks = [];
    let boundary;
    for (const { line, value } of turn.events) {
      if (line > end) continue;
      events.push(value);
      const update = value.method === 'session/update' && value.params.update;
      if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
        chunks.push(update);
      } else if (
        ['tool_call', 'tool_call_update'].includes(update.sessionUpdate) ||
        value.method?.startsWith('fs/') ||
        value.method === 'terminal/create'
      ) {
        boundary = chunks.length;
      }
    }
    const text = chunks.map(chunk => chunk.content.text).join('');
    let reply = null;
    if (turn.stopReason === 'end_turn' && chunks.length > (boundary ?? 0)) {
      const { messageId } = chunks.at(-1);
      const final = chunks.slice(boundary);
      if (messageId) {
        reply = chunks.flatMap(chunk => (chunk.messageId === messageId ? [chunk.content.text] : [])).join('');
      } else if ((boundary !== undefined || final.length === 1) && final.every(chunk => !chunk.messageId)) {
        reply = final.map(chunk => chunk.content.text).join('');
      }
    }

    let calls = turn.calls;
    if (
      calls.some(call => call.lines.some(line => line > end) || call.ambiguousLines?.some(line => line > end))
    ) {
      const starts = new Set(calls.map(call => call.line));
      calls = callsFromEvents(transcript.events.filter(event => event.line <= end)).filter(call =>
        starts.has(call.line)
      );
    }

    return {
      prompt: turn.request.params.prompt[0].text,
      text,
      reply,
      stopReason: turn.stopReason,
      events,
      calls: calls.map(function recordedCall(call) {
        // Sumo correlates the updates. Codex reports terminal output separately from rawOutput.
        const output = [];
        let cwd;
        let exitCode = null;
        let ambiguous = call.missingStart || call.ambiguousTurn || call.status === 'ambiguous';
        for (const line of call.lines) {
          const meta = transcript.events[line - 1]?.value.params?.update?._meta;
          const info = meta?.terminal_info;
          const delta = meta?.terminal_output_delta ?? meta?.terminal_output;
          const exit = meta?.terminal_exit;
          for (const item of [info, delta, exit]) {
            if (item?.terminal_id != null && item.terminal_id !== call.id) ambiguous = true;
          }
          if (typeof info?.cwd === 'string') {
            if (cwd && cwd !== info.cwd) ambiguous = true;
            cwd = info.cwd;
          }
          if (typeof delta?.data === 'string') output.push(delta.data);
          if (Number.isSafeInteger(exit?.exit_code)) exitCode = exit.exit_code;
        }

        return {
          id: String(call.id),
          source: call.source,
          ...(call.title && { title: call.title }),
          kind: call.kind ?? (call.title?.toLowerCase() === 'read' ? 'read' : null),
          status: call.status ?? null,
          paths: call.paths,
          input: call.input ?? null,
          output: call.output ?? null,
          lines: call.lines,
          ...(!ambiguous && (output.length || exitCode !== null)
            ? { terminal: { output: output.join(''), exitCode, ...(cwd && { cwd }) } }
            : {})
        };
      })
    };
  });
}

/** Preserve unknown values. Prompt deltas add, cumulative observations replace. */
export function readings(transcript, durationMs) {
  const result = {
    durationMs: { value: durationMs, unit: 'ms', source: 'performance.now' },
    peakContextTokens: { value: null, unit: 'tokens', source: null }
  };
  const observations = transcript.turns.flatMap(turn => turn.usage);
  const context = observations.filter(item => item.context.used.state !== 'missing');
  if (context.length && context.every(item => item.context.used.state === 'valid')) {
    result.peakContextTokens = {
      value: Math.max(...context.map(item => item.context.used.value)),
      unit: 'tokens',
      source: 'usage_update.used'
    };
  }

  for (const field of ['inputTokens', 'outputTokens', 'cost', 'toolCalls']) {
    const reading = {
      value: null,
      unit: field === 'toolCalls' ? 'calls' : field === 'cost' ? 'unknown' : 'tokens',
      source: null
    };
    result[field] = reading;
    const values = [];
    for (const item of observations) {
      if (field === 'cost') {
        for (const { amount, currency } of item.costs.items) {
          values.push({ item, value: amount.value, currency });
        }
      } else {
        const value =
          field === 'toolCalls'
            ? (item.raw?.toolCalls ??
              item.raw?.tool_calls ??
              (item.tools.state === 'missing' ? undefined : item.tools.value))
            : item.counters[field].value;
        if (value !== undefined) values.push({ item, value });
      }
    }
    if (!values.length) continue;
    if (field === 'cost') {
      const currencies = new Set(values.map(value => value.currency));
      if (currencies.size !== 1 || typeof values[0].currency !== 'string') continue;
      reading.unit = values[0].currency;
    }
    if (
      values.some(
        ({ value }) =>
          !Number.isFinite(value) || value < 0 || (field !== 'cost' && !Number.isSafeInteger(value))
      )
    )
      continue;

    const prompt = values.filter(({ item }) => item.kind === 'prompt_result');
    const chosen = prompt.length ? prompt : values;
    const last = chosen.at(-1);
    if (last.item.cumulative === 'cumulative') {
      reading.value = last.value;
      reading.source = last.item.source;
    } else {
      const byTurn = new Map(chosen.map(observation => [observation.item.turnId, observation]));
      if (byTurn.size !== transcript.turns.length) continue;
      const deltas = prompt.length ? [...byTurn.values()] : chosen;
      if (deltas.length > 1 && deltas.some(({ item }) => item.cumulative !== 'delta')) continue;
      const sum = deltas.reduce((total, { value }) => total + value, 0);
      if (field === 'cost' ? !Number.isFinite(sum) : !Number.isSafeInteger(sum)) continue;
      reading.value = sum;
      reading.source = [...new Set(deltas.map(({ item }) => item.source))].join(', ');
    }
  }

  let count = 0;
  for (const turn of transcript.turns) {
    for (const call of turn.calls) if (call.source === 'tool_call') count++;
  }
  if (count) result.toolCalls = { value: count, unit: 'calls', source: 'tool_call' };

  return result;
}
