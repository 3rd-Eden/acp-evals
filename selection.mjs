import { filterSchema } from './schema.mjs';

const fields = {
  cases: 'case_id', configurations: 'configuration_id', harnesses: 'harness',
  models: 'model', modes: 'mode', repeats: 'repeat',
};

export function selectTrials(cells, filter) {
  if (filter == null) return cells;
  /** @type {Array<[string, (string | number)[]]>} */
  const conditions = Object.entries(filterSchema.parse(filter)).filter(([, values]) => values !== undefined);
  const selected = cells.filter(cell => conditions.every(([key, values]) => values.includes(cell[fields[key]])));
  if (!selected.length) throw new Error('no trials match the filter');
  return selected;
}
