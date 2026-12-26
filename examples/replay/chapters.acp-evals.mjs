import { isDeepStrictEqual } from 'node:util';
import { agent, defineScore, scenario, skill } from 'acp-evals';
import { unchanged } from 'acp-evals/scorers';

const prompt = 'Turn the five takes in takes.csv into WebVTT chapters for reel E0F8. Write chapters.vtt.';
const output = { file: 'chapters.vtt' };

// Each chapter in this reel has one timing line and one title.
function cues(file) {
  return file
    .trimEnd()
    .split(/(?:\r?\n){2,}/)
    .slice(1)
    .map(block => block.split(/\r?\n/));
}

const header = defineScore('WebVTT header', ({ file }) => /^WEBVTT\r?\n\r?\n/.test(file), output);

const titles = defineScore(
  'five titles in order',
  function checkTitles({ file }) {
    const expected = ['Platform hum', 'Ticket gate', 'Brake hiss', 'Signal bell', 'Night train'];
    const actual = cues(file).map(([, ...lines]) => lines.join('\n'));

    return { pass: isDeepStrictEqual(actual, expected), actual, expected };
  },
  output
);

// Compare the time at every cut independently of the decimal separator.
const timing = defineScore(
  'cue times match the takes',
  function checkTimes({ file }) {
    const expected = [
      '00:00.000 --> 00:57.592',
      '00:57.592 --> 02:03.083',
      '02:03.083 --> 02:55.668',
      '02:55.668 --> 02:58.533',
      '02:58.533 --> 03:59.081'
    ];
    const actual = cues(file).map(([time]) => time.replaceAll(',', '.'));

    return { pass: isDeepStrictEqual(actual, expected), actual, expected };
  },
  output
);

// https://www.w3.org/TR/webvtt1/#webvtt-timestamp requires a period before milliseconds.
const timestamps = defineScore(
  'WebVTT timestamps',
  function checkTimestamps({ file }) {
    const times = cues(file).flatMap(([time]) => time.split(' --> '));
    const invalid = times.findLast(time => !/^[0-5]\d:[0-5]\d\.\d{3}$/.test(time));
    const actual = invalid ?? times.at(-1) ?? '';
    const expected = actual.includes(',') ? actual.replace(',', '.') : 'MM:SS.mmm';

    return { pass: invalid === undefined && times.length > 0, actual, expected };
  },
  output
);

export default skill('./skills/chapters/SKILL.md', [
  scenario(prompt, { id: 'chapters', fixtures: './fixtures', conditions: ['absent', 'discovery'] }, [
    agent('reel', [
      unchanged('takes.csv'),
      header,
      titles,
      timing,
      // Remove this requirement to regrade the same files without checking the separator.
      timestamps,
    ])
  ])
]);
