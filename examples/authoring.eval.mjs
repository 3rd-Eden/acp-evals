import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Check whether the opening ATX heading repeats the skill's frontmatter name.
 * @param {string} text Full contents of a SKILL.md file.
 * @returns {boolean}
 */
export function opensWithRedundantTitle(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
  if (!match) return false;
  const nameLine = match[1].split(/\r?\n/).find(line => line.startsWith('name:'));
  if (!nameLine) return false;
  const name = nameLine.slice(5).trim().replace(/^["']|["']$/g, '').trim().toLowerCase();
  if (!name) return false;
  const first = match[2].split(/\r?\n/).find(line => line.trim());
  if (!first) return false;
  const heading = /^#{1,6}\s+(.*?)\s*$/.exec(first.trim());
  if (!heading) return false;
  return heading[1].trim().toLowerCase() === name;
}

/** Check the generated release skill's frontmatter and opening instruction. */
export const checks = {
  'skill does not open with a redundant title': ({ workspace }) => {
    const text = readFileSync(join(workspace, '.agents/skills/release/SKILL.md'), 'utf8');
    const source = text.replace(/\r\n/g, '\n');
    const parts = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(source);
    assert.ok(parts, 'missing initial skill frontmatter');
    assert.match(parts[1], /^name:[ \t]*\S[^\n]*$/m, 'missing skill name');
    const body = parts[2].trimStart();
    assert.ok(body, 'empty skill body');
    assert.doesNotMatch(body, /^#{1,6}(?:\s|$)|^[^\n]+\n[=-]+(?:\s|$)/, 'open with an instruction');
    assert.equal(opensWithRedundantTitle(text), false);
  },
};

/**
 * Build a suite that asks the agent to author a release skill.
 * @param {import('zod').input<typeof import('../schema.mjs').suiteSchema>['configurations']} configurations
 * @param {{source: string, destination: string, kind?: 'agents-md' | 'skill'}} [instructions]
 *   Optional authoring instructions to stage in treatment trials.
 */
export function suite(configurations, instructions) {
  return {
    id: 'skill-authoring',
    configurations,
    cases: [{
      id: 'author-release',
      prompt: 'Create a reusable release skill in .agents/skills/release that tells an agent how to prepare release notes.',
      instructions,
      checks,
    }],
  };
}
