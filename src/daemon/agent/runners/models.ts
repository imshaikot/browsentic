import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { AGENTS, isModelId, type AgentKind, type ModelList } from '@/lib/agents/catalog';
import { stateDir } from '../../lockfile';
import { log } from '../../log';
import type { AgentSettings } from '../config';
import { spawnCli, stopTree, type CliProcess } from './command';
import { childEnv } from './drive';
import type { CommandLister, Listing, ModelLister, Runner } from './types';

export const FRESH_MS = 6 * 60 * 60_000;
export const RETRY_MS = 10 * 60_000;
const LIST_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 512 * 1024;
const MAX_MODELS = 500;

const storePath = join(stateDir, 'models.json');

interface Entry {
  bin: string;
  version?: string;
  stamp?: string;
  /** The last list that read cleanly. A failed read never replaces it. */
  ids?: string[];
  at?: number;
  triedAt: number;
  error?: string;
}

/** What a list was read from: a change to any of it reads the list again. */
type Source = Pick<Entry, 'bin' | 'version' | 'stamp'>;

type Store = Partial<Record<AgentKind, Entry>>;

type Outcome = { ids: string[] } | { error: string };

const inFlight = new Map<AgentKind, Promise<boolean>>();

/** What the picker offers for this agent right now. Reads the cache and nothing else, so it never waits. */
export function modelsFor(kind: AgentKind): ModelList {
  const entry = readStore()[kind];
  const curated = AGENTS[kind].models;
  if (entry?.ids?.length) return { ids: suggestedFirst(entry.ids, curated), from: 'cli', at: entry.at, error: entry.error };
  return { ids: curated, from: 'catalog', error: entry?.error };
}

/**
 * Reads the agent's own list when it is due, one read per agent at a time. Resolves to whether
 * what the picker shows changed, and never rejects.
 */
export function refreshModels(
  runner: Runner,
  settings: AgentSettings,
  version: string | undefined,
  { force = false } = {},
): Promise<boolean> {
  const lister = listerFor(runner, version);
  if (!lister) return Promise.resolve(forget(runner.kind));
  const running = inFlight.get(runner.kind);
  if (running) return running;
  const source: Source = { bin: settings.bin, version, stamp: 'file' in lister ? undefined : lister.stamp?.() };
  if (!force && !due(readStore()[runner.kind], source, lister)) return Promise.resolve(false);

  const reading = read(runner.kind, settings.bin, lister)
    .catch((error: unknown): Outcome => ({ error: String(error) }))
    .then((outcome) => record(runner.kind, source, outcome))
    .catch((error: unknown) => {
      log(`could not keep ${AGENTS[runner.kind].label}'s model list: ${String(error)}`);
      return false;
    })
    .finally(() => inFlight.delete(runner.kind));
  inFlight.set(runner.kind, reading);
  return reading;
}

export function listerFor(runner: Runner, version: string | undefined): ModelLister | undefined {
  return typeof runner.models === 'function' ? runner.models(version) : runner.models;
}

/** A list read on a version that had a lister is no list for one that has none, such as OpenCode 2's for OpenCode 1. */
function forget(kind: AgentKind): boolean {
  const store = readStore();
  if (!store[kind]) return false;
  delete store[kind];
  writeStore(store);
  return true;
}

function due(entry: Entry | undefined, { bin, version, stamp }: Source, lister: ModelLister): boolean {
  if (!entry || entry.bin !== bin || entry.version !== version || entry.stamp !== stamp) return true;
  const age = Date.now() - entry.triedAt;
  if (entry.error) return age >= RETRY_MS;
  return 'file' in lister || age >= FRESH_MS;
}

async function read(kind: AgentKind, bin: string, lister: ModelLister): Promise<Outcome> {
  if ('file' in lister) {
    const path = lister.file();
    let content: string;
    try {
      content = readFileSync(path, 'utf8');
    } catch {
      return { error: `${AGENTS[kind].label} has not written ${basename(path)} yet. It does the first time it runs.` };
    }
    return accepted(() => lister.parse(content)) ?? { error: `${basename(path)} holds no model Browsentic could read.` };
  }

  const listing = await list(kind, bin, lister);
  if ('error' in listing) return listing;
  return accepted(() => lister.parse(listing)) ?? { error: reason(listing) };
}

/** A parser's answer, kept only if it is a usable list: ids a CLI cannot mistake for a flag, no repeats. */
function accepted(parse: () => string[] | null): { ids: string[] } | null {
  let parsed: string[] | null;
  try {
    parsed = parse();
  } catch {
    return null;
  }
  const ids = [...new Set((parsed ?? []).filter(isModelId))].slice(0, MAX_MODELS);
  return ids.length ? { ids } : null;
}

/** The line a person would read as the reason, e.g. "Please sign in to view available models." */
function reason({ stdout, stderr, code }: Listing): string {
  const lines = plain(`${stderr}\n${stdout}`)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const said = lines.find((line) => /error|sign in|log ?in|authenticat/i.test(line));
  if (said) return said.replace(/^error:\s*/i, '').slice(0, 200);
  return code === 0 ? 'It printed no model list Browsentic could read.' : `It exited with code ${code}.`;
}

type Question = Pick<CommandLister, 'args' | 'env'> & { input?: string };

/** Runs one of the CLI's own listings, sealed and timed, with `input` on its stdin when it has to be asked there. */
export function list(kind: AgentKind, bin: string, { args, env, input }: Question): Promise<Listing | { error: string }> {
  const cwd = join(stateDir, 'agents', kind, 'models');
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const command = `"${[basename(bin), ...args].join(' ')}"`;
  const group = process.platform !== 'win32';

  let child: CliProcess;
  try {
    child = spawnCli(bin, args, {
      cwd,
      env: { ...childEnv(kind), ...env?.(cwd), NO_COLOR: '1' },
      detached: group,
      stdin: input === undefined ? 'ignore' : 'pipe',
    });
  } catch (error) {
    return Promise.resolve({ error: (error as Error).message });
  }

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let size = 0;
    let settled = false;
    const done = (result: Listing | { error: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    // The whole group, so a wrapper script's own children go with it.
    const stop = (error: string) => {
      try {
        if (group && child.pid) process.kill(-child.pid, 'SIGKILL');
        else stopTree(child, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      done({ error });
    };
    const timer = setTimeout(() => stop(`${command} did not answer within ${LIST_TIMEOUT_MS / 1000} s.`), LIST_TIMEOUT_MS);
    timer.unref();

    const collect = (append: (text: string) => void) => (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) return stop(`${command} printed more than ${MAX_OUTPUT_BYTES / 1024} KB.`);
      append(chunk.toString());
    };
    child.stdout.on('data', collect((text) => (stdout += text)));
    child.stderr.on('data', collect((text) => (stderr += text)));
    child.on('error', (error) => done({ error: error.message }));
    child.on('close', (code) => done({ stdout, stderr, code }));
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

function record(kind: AgentKind, source: Source, outcome: Outcome): boolean {
  const store = readStore();
  const before = store[kind];
  const now = Date.now();
  const entry: Entry =
    'ids' in outcome
      ? { ...source, ids: outcome.ids, at: now, triedAt: now }
      : { ...source, ids: before?.ids, at: before?.at, triedAt: now, error: outcome.error };
  if ('error' in outcome) log(`could not list ${AGENTS[kind].label}'s models: ${outcome.error}`);
  store[kind] = entry;
  writeStore(store);
  return JSON.stringify([before?.ids, before?.error]) !== JSON.stringify([entry.ids, entry.error]);
}

function readStore(): Store {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(storePath, 'utf8'));
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object') return {};
  const store: Store = {};
  for (const [kind, value] of Object.entries(parsed as Record<string, unknown>)) {
    const entry = entryOf(value);
    if (entry && kind in AGENTS) store[kind as AgentKind] = entry;
  }
  return store;
}

function entryOf(value: unknown): Entry | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.bin !== 'string' || typeof raw.triedAt !== 'number') return null;
  const ids = Array.isArray(raw.ids) ? raw.ids.filter(isModelId) : undefined;
  return {
    bin: raw.bin,
    version: typeof raw.version === 'string' ? raw.version : undefined,
    stamp: typeof raw.stamp === 'string' ? raw.stamp : undefined,
    ids: ids?.length ? ids : undefined,
    at: typeof raw.at === 'number' ? raw.at : undefined,
    triedAt: raw.triedAt,
    error: typeof raw.error === 'string' ? raw.error.slice(0, 200) : undefined,
  };
}

function writeStore(store: Store): void {
  const temporary = `${storePath}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, storePath);
}

function suggestedFirst(ids: string[], curated: string[]): string[] {
  return [...curated.filter((id) => ids.includes(id)), ...ids.filter((id) => !curated.includes(id))];
}

const plain = (text: string) => text.replace(/\u001B\[[0-9;]*[A-Za-z]/g, '');
