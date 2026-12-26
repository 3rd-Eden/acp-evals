import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as authoring from 'acp-evals';
import * as scorers from 'acp-evals/scorers';
import * as testing from 'acp-evals/testing';
import { migrate } from '../../src/migrate.mjs';
import { project } from './plan-project.mjs';

// A possible next revision. These aliases exist only in the source fixtures.
const revision = {
  argv: {
    '--estimate': '--plan',
    '--configuration': '--agent',
    '--mode': '--condition',
    '--output': '--format'
  },
  'acp-evals': {
    target: 'agent',
    project: 'defineConfig',
    criterion: 'defineScore',
    processCheck: 'defineVerifier',
    policy: 'instructions',
    fromFile: 'promptFile',
    bytes: 'readBytes',
    json: 'readJson',
    text: 'readText',
    task: 'scenario',
    requirement: 'score',
    candidate: 'skill',
    processRef: 'verify'
  },
  'acp-evals/scorers': {
    file: 'exists',
    exitCode: 'exits',
    contains: 'hasText',
    within: 'onlyChanges',
    invoked: 'ranScript',
    fixtureRead: 'readFixture',
    read: 'readReference',
    activation: 'skillUsed',
    calls: 'toolCalls',
    preserved: 'unchanged'
  },
  'acp-evals/testing': { assess: 'evaluate' }
};

const support = {
  'AGENTS.md': 'Give a receipt.',
  'parser/SKILL.md': 'Read the guide and run the tool.',
  'parser/references/guide.md': 'Keep repeated tags.',
  'parser/scripts/check.js': 'console.log("done")',
  'parser/evals/cleanup.md': 'Clean up the parser.\n',
  'data/tags.mjs': 'export const tags = []',
  'test.mjs': 'import "./tags.mjs"'
};

const config = `import {defineConfig, defineVerifier, verify, score} from 'acp-evals'
import {exits} from 'acp-evals/scorers'
import {packages} from './shared.mjs'
const verifiers = [
  defineVerifier('final', {base:'final', hidden:'./test.mjs', command:['node','test.mjs'], timeoutMs:3000}, [exits(0), [score('release.packages')]]),
  defineVerifier('control', {base:'original',overlay:[{fromFinal:'tags.mjs',to:'tags.mjs'}],command:['node','--check','tags.mjs'],stdin:'',cwd:'.',timeoutMs:1000}, [exits(1,{when:['discovery']})]),
  defineVerifier('both', [verify('final'), [verify('control')]])
]
export default defineConfig({
  agents:{
    luna:{command:'node', harness:'codex', isolated:true, multiAgent:true, model:'model-a',
      timeoutMs:45000, allowedTools:['read','list'], completeReadCoverage:true, optional:false,
      budget:{sessions:8,concurrency:1,retries:1}},
    astra:{command:'node', model:'model-b', reasoning:'high', optional:true},
    nova:{command:'node', model:'model-c', timeoutMs:330000, allowedTools:[],
      completeReadCoverage:false, isolated:false, multiAgent:false}
  },
  budget:{sessions:10,concurrency:2,retries:0}, taskBudget:{sessions:10,concurrency:2},
  scores:[packages], verifiers:[verifiers]
})
`;
const shared = `import {defineScore,readText,readBytes,readJson} from 'acp-evals'
import * as checks from 'acp-evals/scorers'

export const packages = [[defineScore('release packages', async ({workspace,file}) => {
  const [release, bytes, receipt] = await Promise.all([
    readText(workspace,'release.txt'),readBytes(workspace,'release.txt'),readJson(workspace,'receipt.json')
  ])
  if (release.status==='unavailable') return {status:'unverified', reason:release.message}
  return bytes.status==='ok' && receipt.status==='ok' && release.value===file && file==='api\\nweb\\n' &&
    bytes.value.length===8 && receipt.value.count===2 || {pass:false,message:'Check the package list'}
}, {id:'release.packages',file:'release.txt'})]]
export const rules = [
  checks.exists('release.txt'), [checks.unchanged('tags.mjs'), checks.onlyChanges(['release.txt','receipt.json'])],
  defineScore('calls', checks.toolCalls(), {unit:'calls', min:0, max:3}),
  defineScore('reported', ({reply})=>({value:reply.length,metadata:{kind:'size'}}),{reportOnly:true,unit:'chars'}),
  checks.skillUsed(true,{when:['discovery','explicit']}),
  checks.readReference('references/guide.md'),
  checks.ranScript('scripts/check.js', {exitCode:0}),
  defineScore('final newline', ({file})=>file.endsWith('\\n'), {file:'release.txt'}),
  defineScore('length', ({file})=>file.length, {file:'release.txt',min:8,max:8,unit:'chars'}),
  checks.hasText(), checks.hasText({file:'release.txt', includes:['WEB','api'], ignoreCase:true, when:['discovery']})
]
const scoped = {when:['explicit']}
export const conditional = [
  checks.exists('release.txt', scoped),
  checks.unchanged('tags.mjs', scoped),
  checks.onlyChanges(['release.txt','receipt.json'], scoped),
  checks.readReference('references/guide.md', scoped),
  checks.ranScript('scripts/check.js', scoped),
  checks.skillUsed(false, scoped),
  checks.hasText({includes:['OK'],ignoreCase:false,...scoped}),
  checks.exits(1, scoped),
  defineScore('minimum', checks.toolCalls(), {when:['explicit'],min:3}),
  defineScore('maximum', checks.toolCalls(), {when:['explicit'],max:2}),
  checks.readFixture('tags.mjs', {...scoped,expected:false}),
  checks.readReference('references/guide.md', {...scoped,expected:false})
]
`;
const parser = `import {skill,scenario,promptFile,agent,score,verify} from 'acp-evals'
import {rules} from './shared.mjs'
const targets = ['luna','astra']
export default skill('./parser/SKILL.md', {resources:[
  'references', {path:'scripts/check.js',text:'console.log("bundled")',executable:true}
]}, [
  scenario([promptFile('./parser/evals/cleanup.md'),'Confirm.'], {
    id:'cleanup', timeoutMs:600_000, fixtures:new URL('./data/', import.meta.url), conditions:['discovery','absent'], repeats:2
  }, [agent.each(targets, [rules, score('release.packages'), verify('both')])]),
  scenario('Which dependency?', [agent('luna', {reasoning:'low'}, [])])
])
`;
const release = `import * as acp from 'acp-evals'
export default acp.instructions('./AGENTS.md', [
  acp.scenario('Return a receipt.', [acp.agent('luna', [acp.score('release.packages')])])
])
`;
const focus = `import {instructions,scenario,agent,score} from 'acp-evals'
export default instructions('./AGENTS.md', [
  scenario.only('Check the receipt.', [agent.only('luna', [score.only('release.packages')])])
])
`;
const evaluation = `import {defineConfig,score} from 'acp-evals'
import config from './acp-evals.config.mjs'
import {evaluate} from 'acp-evals/testing'
import {rules,conditional} from './shared.mjs'
const good = {
  originalFiles:{'tags.mjs':'source'}, files:{'tags.mjs':'source','release.txt':'api\\nweb\\n','receipt.json':'{"count":2}'},
  reply:'ok', usage:{toolCalls:{value:3}}, activation:'observed', condition:'discovery',
  activity:{observations:[
    {action:'read',path:'references/guide.md',outcome:'succeeded',turn:1,lines:[2]},
    {action:'execute',path:'scripts/check.js',outcome:'succeeded',exitCode:0,turn:1,lines:[3]}
  ],workspace:{coverage:[{action:'read',path:'tags.mjs',turn:1,complete:true}]}}
}
const reference = score('release.packages')
const results = await Promise.all([
  ...rules.flat().map(rule=>evaluate(rule, good)),
  evaluate(reference, good), evaluate(reference, {files:{}}), evaluate(reference, {}),
  evaluate(reference, {files:{...good.files,'release.txt':'api\\napi\\n'}})
])
const evidence = {...good,condition:'explicit',activation:'ruled_out',verification:{code:1}}
const [included,excluded,registered,discovered] = await Promise.all([
  Promise.all(conditional.map(rule=>evaluate(rule,evidence))),
  Promise.all(conditional.map(rule=>evaluate(rule,good))),
  evaluate(reference, good, {config}),
  evaluate(reference, good, {cwd:process.cwd()})
])
const {agents,budget,taskBudget,verifiers}=config
console.log(JSON.stringify({
  results,included,excluded,registered,discovered,defaults:defineConfig(),agents,budget,taskBudget,
  verifiers:verifiers.map(({id,request,members,rules})=>({id,request,members,rules:rules?.map(rule=>rule.id)}))
}))
`;

const selection = [
  'acp-evals',
  'cleanup',
  '--plan',
  '--agent',
  'luna',
  '--condition',
  'discovery',
  '--format',
  'json'
];

const cli = fileURLToPath(new URL('../../cli.mjs', import.meta.url));
const run = promisify(execFile);

async function observe(cwd) {
  const command = JSON.parse(await readFile(join(cwd, 'commands.json'), 'utf8'));
  assert.deepEqual(command, selection);
  const results = await Promise.all([
    run(process.execPath, [cli, '--plan', '--format', 'json'], { cwd }),
    run(process.execPath, [cli, ...command.slice(1)], { cwd }),
    run(process.execPath, ['evaluate.mjs'], { cwd })
  ]);

  return results.map(result => JSON.parse(result.stdout));
}

test('every public export survives a proposed rename, both directions, including shared scores and verifier groups', async function publicForms(t) {
  for (const [module, exports] of [
    ['acp-evals', authoring],
    ['acp-evals/scorers', scorers],
    ['acp-evals/testing', testing]
  ]) {
    assert.deepEqual(Object.values(revision[module]).sort(), Object.keys(exports).sort());
  }
  const sources = {
    'acp-evals.config.mjs': config,
    'shared.mjs': shared,
    'release.acp-evals.mjs': release,
    'parser.acp-evals.mjs': parser,
    'evaluate.mjs': evaluation,
    'commands.json': JSON.stringify(selection, null, 2)
  };
  const { cwd } = await project(t, { ...support, ...sources });
  const files = Object.keys(sources);
  const baseline = await observe(cwd);
  const [full, selected, observed] = baseline;
  const {
    results: grades,
    included,
    excluded,
    registered,
    discovered,
    defaults,
    agents,
    budget,
    taskBudget,
    verifiers
  } = observed;
  assert.deepEqual(defaults, {
    agents: {},
    budget: { sessions: 10, concurrency: 2, retries: 0 },
    taskBudget: { sessions: 10, concurrency: 2 },
    scores: [],
    verifiers: []
  });
  assert.deepEqual(budget, defaults.budget);
  assert.deepEqual(taskBudget, defaults.taskBudget);
  assert.deepEqual(agents.luna, {
    command: 'node',
    harness: 'codex',
    model: 'model-a',
    optional: false,
    isolated: true,
    multiAgent: true,
    timeoutMs: 45000,
    allowedTools: ['read', 'list'],
    completeReadCoverage: true,
    budget: { sessions: 8, concurrency: 1, retries: 1 }
  });
  assert.deepEqual(agents.astra, {
    command: 'node',
    harness: 'node',
    model: 'model-b',
    optional: true,
    reasoning: 'high',
    budget
  });
  assert.deepEqual(agents.nova, {
    command: 'node',
    harness: 'node',
    model: 'model-c',
    timeoutMs: 330000,
    allowedTools: [],
    completeReadCoverage: false,
    isolated: false,
    multiAgent: false,
    budget
  });
  assert.deepEqual(verifiers, [
    {
      id: 'final',
      request: { base: 'final', hidden: './test.mjs', command: ['node', 'test.mjs'], timeoutMs: 3000 },
      rules: ['exits:0', 'release.packages']
    },
    {
      id: 'control',
      request: {
        base: 'original',
        overlay: [{ fromFinal: 'tags.mjs', to: 'tags.mjs' }],
        command: ['node', '--check', 'tags.mjs'],
        stdin: '',
        cwd: '.',
        timeoutMs: 1000
      },
      rules: ['exits:1']
    },
    {
      id: 'both',
      members: [
        { kind: 'verifier', id: 'final' },
        { kind: 'verifier', id: 'control' }
      ]
    }
  ]);
  assert.deepEqual(
    included.map(result => result.status),
    [
      'passed',
      'passed',
      'passed',
      'passed',
      'passed',
      'passed',
      'failed',
      'passed',
      'passed',
      'failed',
      'passed',
      'failed'
    ]
  );
  assert.deepEqual(excluded, Array(included.length).fill(null));
  assert.deepEqual(registered, grades[12]);
  assert.deepEqual(discovered, registered);
  assert.equal(full.summary.sessions, 10);
  assert.equal(full.summary.live, 0);
  assert.equal(selected.summary.sessions, 2);
  assert.equal(selected.trials[0].agent.timeoutMs, 600_000);
  const checker = selected.trials[0].staged.find(
    entry => entry.path === '.agents/skills/parser/scripts/check.js'
  );
  assert.equal(checker.executable, true);
  assert.equal(selected.summary.verifications, 4);
  assert.equal(selected.focused, false);
  assert.deepEqual(selected.trials[0].agent.settings, { isolated: true, multiAgent: true });
  assert.ok(full.trials.some(row => row.agent.settings.reasoning === 'low' && row.scores.length === 0));
  assert.ok(full.trials.some(row => row.agent.settings.reasoning === 'high' && row.agent.optional));
  assert.ok(
    full.trials
      .filter(row => row.condition === 'absent')
      .every(row => row.scores.every(item => item.verifier !== 'control'))
  );
  assert.deepEqual(
    grades.map(result => result.status),
    [
      'passed',
      'passed',
      'passed',
      'passed',
      'reported',
      'passed',
      'passed',
      'passed',
      'passed',
      'passed',
      'passed',
      'passed',
      'passed',
      'failed',
      'unverified',
      'failed'
    ]
  );
  const [newline, length, reply, file, packages] = grades.slice(8, 13);
  assert.equal(newline.id, 'final newline');
  assert.deepEqual(newline.policy, { file: 'release.txt' });
  assert.deepEqual(length.policy, { file: 'release.txt', min: 8, max: 8, unit: 'chars' });
  assert.equal(length.value, 8);
  assert.deepEqual(reply.policy, { id: reply.id });
  assert.deepEqual(file.policy, { id: file.id, file: 'release.txt', when: ['discovery'] });
  assert.equal(packages.id, 'release.packages');
  assert.equal(grades.at(-1).message, 'Check the package list');
  assert.deepEqual(selected.trials[0].prompts, ['Clean up the parser.\n', 'Confirm.']);
  assert.ok(selected.trials[0].scores.some(item => item.id === 'control.exits:1'));
  const backward = { cwd, files, from: 'v3', to: 'draft', revision, write: true };
  const proposed = await migrate(backward);
  assert.deepEqual(proposed.unresolved, []);
  assert.deepEqual(proposed.written, files);
  const changed = new Set(proposed.edits.map(edit => edit.before));
  for (const table of [revision['acp-evals'], revision['acp-evals/scorers'], revision['acp-evals/testing']]) {
    for (const operation of Object.values(table)) assert.ok(changed.has(operation), operation);
  }
  assert.deepEqual(await migrate(backward), { edits: [], unresolved: [], written: [] });
  assert.match(
    await readFile(join(cwd, 'shared.mjs'), 'utf8'),
    /checks\.invoked\('scripts\/check.js', \{exitCode:0\}\)/
  );
  assert.match(await readFile(join(cwd, 'evaluate.mjs'), 'utf8'), /import \{assess as evaluate\}/);
  const revised = JSON.parse(await readFile(join(cwd, 'commands.json'), 'utf8'));
  const syntax = new Set(revised.map(arg => arg.split('=')[0]));
  for (const spelling of Object.keys(revision.argv)) assert.ok(syntax.has(spelling), spelling);
  assert.deepEqual(revised, [
    'acp-evals',
    'cleanup',
    '--estimate',
    '--configuration',
    'luna',
    '--mode',
    'discovery',
    '--output',
    'json'
  ]);
  const forward = { ...backward, from: 'draft', to: 'v3' };
  const result = await migrate(forward);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(result.written, files);
  assert.deepEqual(await migrate(forward), { edits: [], unresolved: [], written: [] });
  await Promise.all(
    files.map(async file => assert.equal(await readFile(join(cwd, file), 'utf8'), sources[file]))
  );
  assert.deepEqual(await observe(cwd), baseline);
});

test('native proposed aliases turn into executable v3 focused references while keeping shorthand and explicit defaults', async function focusedForms(t) {
  const earlier = focus.replace(
    'instructions,scenario,agent,score',
    'policy as instructions,task as scenario,target as agent,requirement as score'
  );
  const arrays = `import {policy,task,target,candidate} from 'acp-evals'
export default [
  policy('./AGENTS.md', [task('Receipt.', {fixtures:{}}, [target('luna',[])])]),
  candidate('./parser/SKILL.md', [task('Fix tags.', {repeats:1,fixtures:{
    'tags.mjs':'./data/tags.mjs', 'copy.mjs':new URL('./data/tags.mjs', import.meta.url),
    'scripts/run':{text:'echo ok',executable:true},'empty':{text:''}
  }}, [target('astra',[])])])
]`;
  const files = ['focus.acp-evals.mjs', 'maps.acp-evals.mjs'];
  const { cwd } = await project(t, {
    ...support,
    'acp-evals.config.mjs': config,
    'shared.mjs': shared,
    [files[0]]: earlier,
    [files[1]]: arrays
  });
  const forward = { cwd, files, from: 'draft', to: 'v3', revision, write: true };
  const result = await migrate(forward);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(result.written, files);
  assert.equal(await readFile(join(cwd, files[0]), 'utf8'), focus);
  assert.equal(
    await readFile(join(cwd, files[1]), 'utf8'),
    arrays.replace(
      'policy,task,target,candidate',
      'instructions as policy,scenario as task,agent as target,skill as candidate'
    )
  );
  const plan = JSON.parse((await run(process.execPath, [cli, '--plan', '--format', 'json'], { cwd })).stdout);
  assert.equal(plan.focused, true);
  assert.equal(plan.excluded.length, 2);
  assert.equal(plan.summary.sessions, 1);
  assert.deepEqual(
    plan.trials[0].scores.map(item => item.id),
    ['release.packages']
  );
  assert.deepEqual(await migrate(forward), { edits: [], unresolved: [], written: [] });
  const backward = { ...forward, from: 'v3', to: 'draft' };
  assert.deepEqual((await migrate(backward)).written, files);
  assert.deepEqual(await migrate(backward), { edits: [], unresolved: [], written: [] });
  assert.equal(await readFile(join(cwd, files[0]), 'utf8'), earlier);
  assert.equal(await readFile(join(cwd, files[1]), 'utf8'), arrays);
});

test('a fresh draft constructor and v3 reference select the same plans and verdicts as native shared definitions', async function sharedScores(t) {
  const sources = {
    ...support,
    'shared.mjs': shared,
    'acp-evals.config.mjs': config,
    'parser.acp-evals.mjs': parser,
    'release.acp-evals.mjs': release,
    'evaluate.mjs': evaluation,
    'commands.json': JSON.stringify(selection)
  };
  const draft = shared.replaceAll('defineScore', 'rule').replace('import {rule,', 'import {score as rule,');
  const [native, earlier] = await Promise.all([
    project(t, sources),
    project(t, { ...sources, 'shared.mjs': draft })
  ]);
  const files = [
    'shared.mjs',
    'acp-evals.config.mjs',
    'release.acp-evals.mjs',
    'parser.acp-evals.mjs',
    'evaluate.mjs'
  ];
  const options = { cwd: earlier.cwd, files, from: 'draft', to: 'v3', write: true };
  const result = await migrate(options);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(result.written, ['shared.mjs']);
  assert.equal(
    await readFile(join(earlier.cwd, 'shared.mjs'), 'utf8'),
    draft.replace('score as rule', 'defineScore as rule')
  );
  const [baseline, upgraded] = await Promise.all([observe(native.cwd), observe(earlier.cwd)]);
  assert.deepEqual(upgraded, baseline);
  assert.deepEqual(await migrate(options), { edits: [], unresolved: [], written: [] });
  assert.deepEqual((await migrate({ ...options, from: 'v3', to: 'draft' })).written, ['shared.mjs']);
  assert.equal(await readFile(join(earlier.cwd, 'shared.mjs'), 'utf8'), draft);
});
