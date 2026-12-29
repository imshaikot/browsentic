import { AGENTS, type AgentKind, type RunnerStatus } from '@/lib/agents/catalog';
import { log } from '../../log';
import { NO_MODEL, type AgentSettings } from '../config';
import { FRESH_MS, RETRY_MS, list } from './models';
import type { EffortLevels, Runner } from './types';

/** What one release of a CLI said it takes, or that it would not say. */
interface Answer {
  bin: string;
  version?: string;
  levels?: EffortLevels;
  askedAt: number;
}

const answers = new Map<AgentKind, Answer>();
const inFlight = new Map<AgentKind, Promise<boolean>>();

/** The effort choice the picker shows for the model this agent is set to: nothing where there is none to make. */
export function effortStatus(runner: Runner, settings: AgentSettings, version: string | undefined): Pick<RunnerStatus, 'effort' | 'efforts'> {
  const efforts = answerFor(runner.kind, settings, version)?.levels?.[settings.model ?? NO_MODEL];
  if (!efforts?.length) return {};
  return { efforts, effort: highestUpTo(settings.effort, efforts, runner.efforts) };
}

/**
 * The settings to start this CLI with. A release refuses a run over an effort it does not know, so one it
 * lacks becomes the highest it has below that. A CLI that names no effort at all is given what was asked
 * for: Claude Code 2.1.47 takes `--effort` and lists none.
 */
export async function fitEffort(runner: Runner, settings: AgentSettings, version: string | undefined): Promise<AgentSettings> {
  if (!runner.effortLister || !settings.effort || !runner.efforts.includes(settings.effort)) return settings;
  if (!answerFor(runner.kind, settings, version)) await refreshEfforts(runner, settings, version);
  const taken = Object.values(answerFor(runner.kind, settings, version)?.levels ?? {}).flat();
  if (!taken.length) return settings;
  const effort = highestUpTo(settings.effort, taken, runner.efforts);
  if (effort !== settings.effort) log(`${version ?? AGENTS[runner.kind].label} has no effort "${settings.effort}"; running at ${effort ?? 'its default'}`);
  return { ...settings, effort };
}

/** Asks the CLI again when its answer is due. Resolves to whether the answer changed, and never rejects. */
export function refreshEfforts(
  runner: Runner,
  settings: AgentSettings,
  version: string | undefined,
  { force = false } = {},
): Promise<boolean> {
  const { kind, effortLister } = runner;
  if (!effortLister) return Promise.resolve(false);
  const running = inFlight.get(kind);
  if (running) return running;
  const before = answerFor(kind, settings, version);
  if (!force && before && Date.now() - before.askedAt < (before.levels ? FRESH_MS : RETRY_MS)) return Promise.resolve(false);

  const asking = list(kind, settings.bin, effortLister)
    .catch((error: unknown) => ({ error: String(error) }))
    .then((listing) => {
      const levels = 'error' in listing ? null : effortLister.parse(listing);
      if (!levels) log(`${AGENTS[kind].label} did not say which efforts it takes${'error' in listing ? `: ${listing.error}` : ''}`);
      answers.set(kind, { bin: settings.bin, version, levels: levels ?? before?.levels, askedAt: Date.now() });
      return levels !== null && JSON.stringify(levels) !== JSON.stringify(before?.levels);
    })
    .finally(() => inFlight.delete(kind));
  inFlight.set(kind, asking);
  return asking;
}

/** Another binary or release may take other efforts, so its answer is no answer for this one. */
function answerFor(kind: AgentKind, { bin }: AgentSettings, version: string | undefined): Answer | undefined {
  const answer = answers.get(kind);
  return answer?.bin === bin && answer.version === version ? answer : undefined;
}

function highestUpTo(asked: string | undefined, offered: string[], order: string[]): string | undefined {
  if (!asked) return undefined;
  return order.slice(0, order.indexOf(asked) + 1).findLast((level) => offered.includes(level));
}
