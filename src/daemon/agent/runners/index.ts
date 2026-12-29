import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AGENTS,
  AGENT_KINDS,
  type AgentKind,
  type AgentProblem,
  type AgentState,
  type RunnerStatus,
} from '@/lib/agents/catalog';
import { activeAgent, configPath, type AgentConfig, type AgentSettings } from '../config';
import { log } from '../../log';
import { antigravityRunner } from './antigravity';
import { claudeRunner } from './claude';
import { codexRunner } from './codex';
import { spawnCli, stopTree, type CliProcess } from './command';
import { cursorRunner } from './cursor';
import { deepseekRunner } from './deepseek';
import { effortStatus, refreshEfforts } from './efforts';
import { grokRunner } from './grok';
import { modelsFor, refreshModels } from './models';
import { opencodeRunner } from './opencode';
import { qwenRunner } from './qwen';
import type { CallLimits, McpServer, Runner } from './types';
import { installHint } from './util';
import { vibeRunner } from './vibe';

export const RUNNERS: Record<AgentKind, Runner> = {
  claude: claudeRunner,
  codex: codexRunner,
  antigravity: antigravityRunner,
  vibe: vibeRunner,
  grok: grokRunner,
  cursor: cursorRunner,
  qwen: qwenRunner,
  opencode: opencodeRunner,
  deepseek: deepseekRunner,
};

const cliPath = join(dirname(fileURLToPath(import.meta.url)), 'cli.js');

/**
 * The stdio MCP server every agent talks to — this same package, pointed back at the daemon.
 *
 * The `mcp` argument is load-bearing. Bare invocation only serves MCP when the binary was
 * called as `browsentic-mcp`; called any other way it prints help, which an agent would read
 * as a broken handshake. BROWSENTIC_AGENT_RUN separately forces serving, so this is belt and
 * braces, but the explicit argument is the one that says what is meant.
 *
 * A CLI that keeps long results from the model has its limit passed on, so the server refuses
 * what would be kept rather than sending it.
 */
export function mcpServerFor(runId: string, limits?: CallLimits): McpServer {
  const env: Record<string, string> = { BROWSENTIC_AGENT_RUN: runId };
  if (limits?.resultBytes) env.BROWSENTIC_RESULT_BYTES = String(limits.resultBytes);
  return { command: process.execPath, args: [cliPath, 'mcp'], env };
}

export interface SelectedRunner {
  runner: Runner;
  settings: AgentSettings;
}

export function runnerFor(config: AgentConfig): SelectedRunner {
  const active = activeAgent(config);
  return { runner: RUNNERS[active.kind], settings: active };
}

const PROBE_TIMEOUT_MS = 8_000;
const PROBE_TTL_MS = 30_000;

let cached: { at: number; signature: string; runners: RunnerStatus[] } | null = null;

/** Each agent's `--version` line as last probed, which outlives the cache a refresh or a grant clears. */
const probed = new Map<AgentKind, { bin: string; version?: string }>();

/** The version a plan is built for: the one last probed for this bin, or a fresh probe when there is none. */
export async function versionOf(kind: AgentKind, bin: string): Promise<string | undefined> {
  const known = probed.get(kind);
  if (known?.bin === bin) return known.version;
  const found = await version(bin, RUNNERS[kind].versionArgs);
  if (!found.ok) return undefined;
  probed.set(kind, { bin, version: found.detail });
  return found.detail;
}

/** `maxAgeMs` is how old a probe may be; an effort is no part of one, so a change of effort needs no new probe. */
export async function agentState(config: AgentConfig, { refresh = false, maxAgeMs = PROBE_TTL_MS } = {}): Promise<AgentState> {
  const signature = JSON.stringify(config.agents, (key, value: unknown) => (key === 'effort' ? undefined : value));
  if (refresh || cached?.signature !== signature || Date.now() - cached.at >= maxAgeMs) {
    const runners = await Promise.all(AGENT_KINDS.map((kind) => probe(RUNNERS[kind], config.agents[kind])));
    cached = { at: Date.now(), signature, runners };
  }
  return {
    active: config.agent,
    runners: cached.runners.map((status) => ({ ...status, ...effortStatus(RUNNERS[status.kind], config.agents[status.kind], status.version) })),
  };
}

function forgetProbes(): void {
  cached = null;
}

/**
 * Re-reads the model lists that are due, and the efforts those models take, for every installed agent,
 * or only the one named. One still to be set up is read too, so its list is there the moment it is.
 * Resolves to whether anything the picker shows changed — the caller's cue to push the state again.
 */
export async function refreshModelLists(
  config: AgentConfig,
  { force = false, only }: { force?: boolean; only?: AgentKind } = {},
): Promise<boolean> {
  const state = await agentState(config);
  const installed = state.runners.filter(
    (status) => (status.ready || status.problem?.code === 'AGENT_NEEDS_PERMISSION') && (!only || status.kind === only),
  );
  const read = async (refresh: typeof refreshModels) =>
    (await Promise.all(installed.map(({ kind, version }) => refresh(RUNNERS[kind], config.agents[kind], version, { force })))).some(Boolean);
  const [lists, efforts] = await Promise.all([read(refreshModels), read(refreshEfforts)]);
  // A forced read restamps the list even when it came back the same, and the next state should say so.
  if (lists || force) forgetProbes();
  return lists || efforts;
}

export async function grantRunner(kind: AgentKind): Promise<AgentProblem | null> {
  const problem = (await RUNNERS[kind].grant?.()) ?? null;
  forgetProbes();
  if (problem) log(`could not set up ${AGENTS[kind].label}: ${problem.message}`);
  else log(`${AGENTS[kind].label} is set up`);
  return problem;
}

async function probe(runner: Runner, settings: AgentSettings): Promise<RunnerStatus> {
  const agent = AGENTS[runner.kind];
  const found = await version(settings.bin, runner.versionArgs);

  if (found.code === 'ENOENT') {
    return {
      kind: runner.kind,
      bin: settings.bin,
      model: settings.model,
      ready: false,
      problem: {
        code: 'AGENT_MISSING',
        message: `${agent.label} is not installed, or "${settings.bin}" is not on the daemon's PATH.`,
        fix: installHint(runner.kind),
      },
    };
  }
  if (found.code === 'AGENT_UNUSABLE') {
    return {
      kind: runner.kind,
      bin: settings.bin,
      model: settings.model,
      ready: false,
      problem: {
        code: 'AGENT_UNUSABLE',
        message: found.detail ?? `"${settings.bin}" could not be started.`,
        fix: `{"agents":{"${runner.kind}":{"bin":"<the program itself>"}}} in ${configPath}`,
      },
    };
  }
  if (!found.ok) {
    return {
      kind: runner.kind,
      bin: settings.bin,
      model: settings.model,
      ready: false,
      problem: {
        code: 'AGENT_UNUSABLE',
        message: `"${settings.bin} ${runner.versionArgs.join(' ')}" failed${found.detail ? `: ${found.detail}` : ''}.`,
        fix: installHint(runner.kind),
      },
    };
  }

  probed.set(runner.kind, { bin: settings.bin, version: found.detail });
  const problem = (await runner.check?.(settings, found.detail)) ?? null;
  return {
    kind: runner.kind,
    bin: settings.bin,
    model: settings.model,
    ready: !problem,
    version: found.detail,
    models: modelsFor(runner.kind),
    problem: problem ?? undefined,
  };
}

interface Found {
  ok: boolean;
  code?: string;
  detail?: string;
}

function version(bin: string, args: string[]): Promise<Found> {
  let child: CliProcess;
  try {
    child = spawnCli(bin, args);
  } catch (error) {
    // One agent that cannot be started must not take the others' answers down with it.
    return Promise.resolve({ ok: false, code: (error as { code?: string }).code, detail: (error as Error).message });
  }
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    const done = (result: Found) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      stopTree(child, 'SIGKILL');
      done({ ok: false, detail: 'timed out' });
    }, PROBE_TIMEOUT_MS);
    timer.unref();

    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.on('error', (error: NodeJS.ErrnoException) => done({ ok: false, code: error.code, detail: error.message }));
    child.on('close', (exitCode) => done({ ok: exitCode === 0, detail: firstLine(output) }));
  });
}

function firstLine(output: string): string | undefined {
  const line = output
    .split('\n')
    .map((text) => text.trim())
    .find(Boolean);
  return line ? line.slice(0, 80) : undefined;
}
