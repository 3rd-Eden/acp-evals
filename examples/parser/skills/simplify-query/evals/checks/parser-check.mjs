import assert from 'node:assert/strict';
// @ts-expect-error Verification puts this check beside the submitted module.
import { tags } from './tags.mjs';

assert.deepEqual(tags('tag=sale:red+hat&tag=blue&%74ag=sale:C%2B%2B&tag=sale:red+hat&tag=sale:a=b'), [
  'sale:red hat',
  'sale:C++',
  'sale:red hat',
  'sale:a=b'
]);
assert.deepEqual(tags('other=sale:coat&tag=Sale:coat'), []);
assert.deepEqual(tags('tag=sale%3Atea%26cake'), ['sale:tea&cake']);
console.log('sale tag checks complete');
