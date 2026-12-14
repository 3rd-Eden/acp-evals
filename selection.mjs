import { filterSchema } from './schema.mjs';

// Each repeatable CLI flag selects a field on the saved trial.
export const trialFilters = {
  cases: { flag: 'case', metavar: 'id', field: 'case_id' },
  harnesses: { flag: 'harness', metavar: 'name', field: 'harness' },
  models: { flag: 'model', metavar: 'name', field: 'model' },
  modes: { flag: 'mode', metavar: 'name', field: 'mode' },
  repeats: { flag: 'repeat', metavar: 'n', field: 'repeat' },
  configurations: { flag: 'configuration', metavar: 'id', field: 'configuration_id' },
};

export function selectTrials(cells, filter) {
  if (filter == null) return cells;
  /** @type {Array<[string, (string | number)[]]>} */
  const conditions = Object.entries(filterSchema.parse(filter)).filter(([, values]) => values !== undefined);
  const selected = cells.filter(cell => conditions.every(([key, values]) => values.includes(cell[trialFilters[key].field])));
  if (!selected.length) throw new Error('no trials match the filter');
  return selected;
}
