export const suitePattern = /\.acp-evals\.(?:mjs|js|ts)$/;
export const configPattern = /^acp-evals\.config\.(?:mjs|js|ts)$/;
export const ignored = new Set(['.git', 'node_modules', '.acp-evals', '.cache', '.aws', '.ssh']);

const privateFiles =
  /^(?:AGENTS\.md|checks?|tests?|fixtures|__tests__|plan|(?:graders?|scores?|scorers?|verifiers?)(?:\..*)?)$|\.(?:eval|test|spec)\.[cm]?[jt]sx?$/i;

/** Exclude evaluator sources, credentials and private storage from fixture trees and change queries. */
export const reserved = name =>
  ignored.has(name) ||
  /^(?:evals?|\.env(?:\..*)?|\.npmrc|\.netrc|\.codex|\.claude|\.gemini|\.opencode|\.cursor|credentials\.json|auth\.json)$/i.test(
    name
  ) ||
  suitePattern.test(name) ||
  configPattern.test(name);

/** Decide which files are implicit skill resources, including deleted paths in a change query. */
export function skillResource(name) {
  return !reserved(name) && !privateFiles.test(name);
}

/** An exact selection includes its descendants but never siblings with the same prefix. */
export function selectedResource(path, resources) {
  return resources.some(item => item === path || path.startsWith(item + '/'));
}
