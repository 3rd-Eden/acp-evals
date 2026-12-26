import { defineScore } from 'acp-evals';

export const platform = defineScore(
  'tags.mjs contains new URLSearchParams without split or decodeURIComponent',
  ({ file }) => /new\s+URLSearchParams\s*\(/.test(file) && !/decodeURIComponent|\.split\s*\(/.test(file),
  { id: 'parser.platform', file: 'tags.mjs' }
);
