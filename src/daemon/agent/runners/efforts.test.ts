import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { stateDir } from '../../lockfile';
import type { AgentSettings } from '../config';
import { claudeRunner } from './claude';
import { codexRunner } from './codex';
import { effortStatus, fitEffort, refreshEfforts } from './efforts';
import { stubCli, transcript } from './fixtures/support';

const bin = join(stateDir, 'effort-bin');
const calls = join(stateDir, 'effort-calls.log');

/** A Claude Code that answers the handshake as that release did, once it has been asked and its stdin closed. */
const release = (version: string) => {
  const [answer] = transcript('claude', `${version}-handshake.jsonl`);
  return stubCli(
    join(bin, `claude-${version}`),
    `let asked = '';
process.stdin.on('data', (chunk) => (asked += chunk)).on('end', () => {
  require('node:fs').appendFileSync(${JSON.stringify(calls)}, asked);
  if (JSON.parse(asked).request.subtype === 'initialize') console.log(${JSON.stringify(answer)});
});`,
  );
};

const asked = () => (existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean).length : 0);
const claude = (settings: AgentSettings, version: string) => ({
  shown: () => effortStatus(claudeRunner, settings, version),
  fitted: async () => (await fitEffort(claudeRunner, settings, version)).effort,
  refresh: (force = false) => refreshEfforts(claudeRunner, settings, version, { force }),
});

let releases: Record<'2.1.47' | '2.1.100' | '2.1.358', string>;
let mute: string;

beforeAll(() => {
  mkdirSync(bin, { recursive: true });
  releases = { '2.1.47': release('2.1.47'), '2.1.100': release('2.1.100'), '2.1.358': release('2.1.358') };
  mute = stubCli(join(bin, 'claude-mute'), `require('node:fs').appendFileSync(${JSON.stringify(calls)}, 'mute\\n'); process.exit(1);`);
});

beforeEach(() => {
  rmSync(calls, { force: true });
});

describe('what the picker offers', () => {
  test('is nothing until the CLI has answered, then what the chosen model takes', async () => {
    const opus = claude({ bin: releases['2.1.358'], model: 'opus', effort: 'high' }, 'fresh');
    const before = opus.shown();
    expect([before, await opus.refresh(), opus.shown()]).toEqual([{}, true, { efforts: ['low', 'medium', 'high', 'xhigh', 'max'], effort: 'high' }]);
  });

  test('is nothing for a model that takes none, or one the CLI does not list', async () => {
    const on = (model: string) => claude({ bin: releases['2.1.358'], model, effort: 'high' }, '2.1.358');
    await on('opus').refresh();
    expect([on('claude-haiku-4-5-20251001').shown(), on('some-deployment').shown()]).toEqual([{}, {}]);
  });

  test('shows an effort set for every model as the one this model runs it at', async () => {
    const opus = claude({ bin: releases['2.1.358'], model: 'claude-opus-4-6', effort: 'xhigh' }, '2.1.358');
    await opus.refresh();
    expect(opus.shown()).toEqual({ efforts: ['low', 'medium', 'high', 'max'], effort: 'high' });
  });

  test('is nothing on a release that lists no efforts, and for an agent never asked', async () => {
    const old = claude({ bin: releases['2.1.47'], model: 'opus', effort: 'high' }, '2.1.47');
    await old.refresh();
    expect([old.shown(), effortStatus(codexRunner, { bin: 'codex', effort: 'high' }, '0.155.1')]).toEqual([{}, {}]);
  });
});

describe('what a run is started with', () => {
  test('is the effort asked for, where the release takes it', async () => {
    expect(await claude({ bin: releases['2.1.358'], model: 'opus', effort: 'xhigh' }, '2.1.358').fitted()).toBe('xhigh');
  });

  // 2.1.100 ends the run with "argument 'xhigh' is invalid".
  test('is the next one down on a release that would refuse it', async () => {
    expect(await claude({ bin: releases['2.1.100'], model: 'sonnet', effort: 'xhigh' }, '2.1.100').fitted()).toBe('high');
  });

  // 2.1.47 takes --effort and lists no levels, so what was asked for is all there is to go on.
  test('is left alone where the CLI lists none, or will not answer', async () => {
    expect([
      await claude({ bin: releases['2.1.47'], effort: 'high' }, '2.1.47').fitted(),
      await claude({ bin: mute, effort: 'high' }, 'mute').fitted(),
    ]).toEqual(['high', 'high']);
  });

  test('asks nothing of the CLI when no effort is set, and once however many runs start', async () => {
    await claude({ bin: releases['2.1.358'] }, 'unasked').fitted();
    const unset = asked();
    const set = claude({ bin: releases['2.1.358'], effort: 'low' }, 'unasked');
    await Promise.all([set.fitted(), set.fitted()]);
    await set.fitted();
    expect([unset, asked()]).toEqual([0, 1]);
  });
});

describe('asking again', () => {
  test('waits six hours after an answer and ten minutes after none, unless told to', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    const answering = claude({ bin: releases['2.1.358'] }, 'timed');
    await answering.refresh();
    now.mockReturnValue(6 * 60 * 60_000 - 1);
    await answering.refresh();
    const early = asked();
    await answering.refresh(true);
    const silent = claude({ bin: mute }, 'timed');
    await silent.refresh();
    await silent.refresh();
    now.mockReturnValue(6 * 60 * 60_000 + 10 * 60_000);
    await silent.refresh();
    now.mockRestore();
    expect([early, asked()]).toEqual([1, 4]);
  });

  test('a new release starts over, since the last one may have taken other efforts', async () => {
    const settings = { bin: releases['2.1.358'], model: 'opus' };
    await claude(settings, 'one').refresh();
    expect([claude(settings, 'one').shown().efforts?.length, claude(settings, 'two').shown()]).toEqual([5, {}]);
  });
});
