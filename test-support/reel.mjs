#!/usr/bin/env node
// A scripted ACP peer for reel E0F8. Its default subtitle template uses a comma.
import { existsSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { agent, ndJsonStream } from '@agentclientprotocol/sdk';
import { parse } from 'csv-parse/sync';

const peer = agent({ name: 'reel' })
  .onRequest('initialize', () => ({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] }))
  .onRequest('session/new', () => ({
    sessionId: 'E0F8',
    models: { currentModelId: 'scripted', availableModels: [{ modelId: 'scripted', name: 'Scripted' }] }
  }))
  .onRequest('session/prompt', async function chapters({ params, client }) {
    const { sessionId } = params;
    /** @type {Array<['search' | 'read' | 'edit', string, string[] | {content: string}]>} */
    const calls = [];
    let separator = ',';
    if (existsSync('.agents/skills')) {
      const skills = await readdir('.agents/skills');
      calls.push(['search', '.agents/skills', skills]);
      if (skills.includes('chapters')) {
        const skill = '.agents/skills/chapters/SKILL.md';
        const instructions = await readFile(skill, 'utf8');
        calls.push(['read', skill, { content: instructions }]);
        if (instructions.includes('MM:SS.mmm')) separator = '.';
      }
    }

    const csv = await readFile('takes.csv', 'utf8');
    calls.push(['read', 'takes.csv', { content: csv }]);
    const takes = /** @type {{ title: string, ms: string }[]} */ (parse(csv, { columns: true }));
    const blocks = ['WEBVTT'];
    let elapsed = 0;
    for (const { title, ms } of takes) {
      const start = new Date(elapsed).toISOString().slice(14, 23);
      elapsed += Number(ms);
      const end = new Date(elapsed).toISOString().slice(14, 23);
      blocks.push((start + ' --> ' + end).replaceAll('.', separator) + '\n' + title);
    }

    const path = 'chapters.vtt';
    const content = blocks.join('\n\n') + '\n';
    await writeFile(path, content, { flag: 'wx' });
    calls.push(['edit', path, { content }]);
    const saved = await readFile(path, 'utf8');
    calls.push(['read', path, { content: saved }]);
    if (saved !== content) throw new Error('Chapter file differs from the text written');

    for (const [kind, path, rawOutput] of calls) {
      const title = kind + ' ' + path;
      await client.notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: title,
          title,
          kind,
          status: 'completed',
          locations: [{ path: resolve(path) }],
          rawOutput
        }
      });
    }

    await client.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'final',
        content: { type: 'text', text: 'Wrote five chapters to chapters.vtt.' }
      }
    });

    return { stopReason: 'end_turn' };
  });

const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
await peer.connect(stream).closed;
