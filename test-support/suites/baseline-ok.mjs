import { suite as releaseSuite } from '../../examples/release.eval.mjs';
import { localConfiguration } from '../capture.mjs';

export const suite = {
  ...releaseSuite([localConfiguration]),
  id: 'baseline-ok',
  gates: { quality: { pass: ['present'], allowFailure: ['absent'] } },
};
