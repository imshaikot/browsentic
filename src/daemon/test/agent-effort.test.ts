import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { AGENT_KINDS, type AgentState } from '@/lib/agents/catalog';
import type { ActionResult, ExtensionRequest } from '@/lib/actions/protocol';
import { stubCli, transcript } from '../agent/runners/fixtures/support';
import { configPath, readAgentConfig } from '../agent/config';
import { startDaemon, type Daemon } from '../daemon';
import { readLockfile, stateDir } from '../lockfile';
import { RemoteBridge } from '../remote-bridge';
import { FakeBrowser } from './fake-browser';

const ALL = ['low', 'medium', 'high', 'xhigh', 'max'];

let daemon: Daemon;
let claude: string;
let control: RemoteBridge;
let browser: FakeBrowser;

beforeAll(async () => {
  const [answer] = transcript('claude', '2.1.358-handshake.jsonl');
  mkdirSync(join(stateDir, 'bin'), { recursive: true });
  claude = stubCli(
    join(stateDir, 'bin', 'claude'),
    `if (process.argv[2] === '--version') console.log('2.1.358 (Claude Code)'); else process.stdin.resume().on('end', () => console.log(${JSON.stringify(answer)}));`,
  );
  daemon = await startDaemon({ version: '0.0.0-test', idleExit: false });
});

afterAll(async () => {
  await daemon?.stop();
});

beforeEach(async () => {
  rmSync(configPath, { force: true });
  const absent = Object.fromEntries(AGENT_KINDS.map((kind) => [kind, { bin: join(stateDir, 'bin', `no-${kind}`) }]));
  writeFileSync(configPath, JSON.stringify({ agents: { ...absent, claude: { bin: claude, model: 'opus' } } }));
  control = await RemoteBridge.connect(daemon.port, readLockfile()!.token);
  const { code } = await control.pair();
  browser = await FakeBrowser.connect(
    daemon.port,
    { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop', installId: 'install-chrome-0001', browser: 'Google Chrome' },
    { kind: 'pair', code },
  );
  await control.agent({ models: 'claude' });
});

afterEach(async () => {
  browser.close();
  await control.close();
});

let asks = 0;

async function ask(frame: { t: 'setAgentModel'; model: string | null } | { t: 'setAgentEffort'; model: string | null; effort: string | null }): Promise<ActionResult<AgentState>> {
  const id = `ask-${++asks}`;
  browser.tell({ ...frame, id, agent: 'claude' } as Extract<ExtensionRequest, { t: typeof frame.t }>);
  for (;;) {
    const answer = (await browser.frames('agentInfo')).find((info) => info.id === id);
    if (answer) return answer.result;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const shown = (result: ActionResult<AgentState>) => {
  const { model, efforts, effort } = (result.ok && result.data.runners.find((runner) => runner.kind === 'claude')) || {};
  return [model, effort, efforts];
};

test('an effort picked in the panel is kept for its model, and the choice goes with a model that has none', async () => {
  const picked = shown(await ask({ t: 'setAgentEffort', model: 'opus', effort: 'high' }));
  const elsewhere = shown(await ask({ t: 'setAgentModel', model: 'fable' }));
  const none = shown(await ask({ t: 'setAgentModel', model: 'claude-haiku-4-5-20251001' }));
  const back = shown(await ask({ t: 'setAgentModel', model: 'opus' }));
  expect([picked, elsewhere, none, back]).toEqual([
    ['opus', 'high', ALL],
    ['fable', undefined, ALL],
    ['claude-haiku-4-5-20251001', undefined, undefined],
    ['opus', 'high', ALL],
  ]);
});

test('an effort the agent does not take is refused, and nothing is written', async () => {
  const refused = await ask({ t: 'setAgentEffort', model: 'opus', effort: '--dangerously-skip-permissions' });
  expect([refused.ok || refused.error.code, readAgentConfig().agents.claude.effort]).toEqual(['INVALID_INPUT', undefined]);
});
