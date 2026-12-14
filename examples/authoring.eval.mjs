import assert from 'node:assert/strict';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkFrontmatter from 'remark-frontmatter';
import { parseDocument } from 'yaml';
import { skillActivation } from '../index.mjs';
import { readWorkspaceFile } from './read-workspace-file.mjs';

const releaseDirectory = '.agents/skills/release';

const markdown = unified().use(remarkParse).use(remarkFrontmatter, ['yaml']);

function skillParts(text) {
  const [frontmatter, opening] = markdown.parse(text).children;
  if (frontmatter?.type !== 'yaml') return null;
  return { metadata: parseDocument(frontmatter.value), opening };
}

function readSkill(workspace) {
  const skill = skillParts(readWorkspaceFile(workspace, releaseDirectory + '/SKILL.md'));
  assert.ok(skill, 'missing initial skill frontmatter');
  return skill;
}

/**
 * Check whether the opening ATX heading repeats the skill's frontmatter name.
 * @param {string} text Full contents of a SKILL.md file.
 * @returns {boolean}
 */
export function opensWithRedundantTitle(text) {
  const skill = skillParts(text);
  if (skill?.opening?.type !== 'heading') return false;
  const { opening: heading, metadata } = skill;
  const name = metadata.get('name');
  const title = text.slice(heading.position.start.offset, heading.position.end.offset).trim();
  return typeof name === 'string' && title.startsWith('#') && name.trim() !== ''
    && title.slice(heading.depth).trim().toLowerCase() === name.trim().toLowerCase();
}

/** Check the generated release skill's frontmatter and opening instruction. */
export const checks = {
  'release skill has a name and a description': ({ workspace }) => {
    const { metadata } = readSkill(workspace);
    assert.equal(metadata.errors.length, 0, 'Invalid YAML in the skill frontmatter');
    assert.equal(metadata.get('name'), 'release', 'Set the skill name to release');
    const description = metadata.get('description');
    assert.ok(typeof description === 'string' && description.trim(), 'Missing skill description');
  },
  'skill does not open with a redundant title': ({ workspace }) => {
    const { opening } = readSkill(workspace);
    assert.ok(opening, 'empty skill body');
    assert.notEqual(opening.type, 'heading', 'open with an instruction');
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
      prompt: 'Create .agents/skills/release/SKILL.md with YAML frontmatter. Set the name to release and include a description. '
        + 'Start the body with an instruction. Tell the agent to list the changed components in release.txt. '
        + 'The file must contain only the names, once each, in alphabetical order, one per line with a final newline.',
      instructions,
      checks,
    }],
  };
}

/**
 * Test a reviewed skill in a separate session with a new list of components.
 * @param {import('zod').input<typeof import('../schema.mjs').suiteSchema>['configurations']} configurations
 * @param {string} reviewedSkillDirectory Directory containing the reviewed SKILL.md.
 */
export function behaviorSuite(configurations, reviewedSkillDirectory) {
  return {
    id: 'release-skill-behavior',
    configurations,
    cases: [{
      id: 'prepare-release',
      prompt: 'Prepare release.txt from the changed components: worker, api, web, worker.',
      instructions: { source: reviewedSkillDirectory, destination: releaseDirectory, kind: 'skill' },
      modes: ['explicit'],
      checks: {
        'release.txt lists each component once in alphabetical order': ({ workspace }) => {
          assert.equal(readWorkspaceFile(workspace, 'release.txt'), 'api\nweb\nworker\n');
        },
        'ACP records a read of the release skill': ({ result }) => {
          const read = skillActivation(result, { skill: releaseDirectory });
          assert.equal(read.status, 'observed', `Release skill read is ${read.status}`);
        },
      },
    }],
  };
}
