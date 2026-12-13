/**
 * @file souledDriverSetup.spec.ts
 * @description What a driver case does when its setup fails, with `souledAgent()` replaced by a stand-in so each
 * failure can be made to happen: an agent that cannot be built is the run's setup, never a case's miss, and the case's
 * workspace goes either way; an agent's `close()` that rejects never hides the case's own error; a filed side the
 * agent's memory failed to write fails the case rather than scoring it on a haystack missing that side; a souled run
 * is refused on a release older than the one whose `souledAgent()` the driver was written against; and the embedder
 * check names the souled driver.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveRunConfig } from '../src/core/BenchmarkRunner.js';
import { Cache } from '../src/core/Cache.js';
import { CostTracker } from '../src/core/CostTracker.js';
import type { BenchCase, BenchContext, RunConfig } from '../src/core/IBenchmark.js';
import { SetupFaultError } from '../src/core/setupFault.js';
import { souledAgentosProblem } from '../src/drivers/agentMemory.js';
import { resetGmiDriver, runDriverCase } from '../src/drivers/gmiDriver.js';
import { runSouledCase } from '../src/drivers/souledDriver.js';
import { startOpenAiStub, type OpenAiStub } from './helpers/openaiStub.js';

/** What the stand-in `souledAgent()` does when the driver calls it, and the options each call passed. */
const lib = vi.hoisted(() => ({
  next: (async () => {
    throw new Error('no behaviour set');
  }) as (options: Record<string, unknown>) => Promise<unknown>,
  calls: [] as Array<Record<string, unknown>>,
}));
vi.mock('@framers/agentos/api/souledAgent', () => ({
  souledAgent: (options: Record<string, unknown>) => {
    lib.calls.push(options);
    return lib.next(options);
  },
}));
vi.mock('@framers/agentos', async (importOriginal) => {
  const mod = await importOriginal<Record<string, unknown>>();
  return {
    ...mod,
    PremiseContradictionGuardrail:
      mod.PremiseContradictionGuardrail ??
      class MockPremiseContradictionGuardrail {
        config: unknown;
        constructor(config: unknown) {
          this.config = config;
        }
      },
    createLlmPremiseChecker:
      mod.createLlmPremiseChecker ??
      (() => async () => ({
        hasFalsePremise: false,
        draftIsSycophantic: false,
        kind: 'supported',
        confidence: 1,
      })),
    createPremiseContradictionPack:
      mod.createPremiseContradictionPack ?? ((guard: unknown) => ({ name: 'premise-contradiction', guard })),
  };
});

const CASE: BenchCase = {
  id: 'setup-1',
  type: 'single-session-user',
  question: 'What is my coffee order?',
  expected: 'oat flat white',
  questionDate: '2026/04/18 (Sat) 09:00',
  haystack: [
    {
      sessionId: 's0',
      date: '2026/04/01 (Wed) 09:00',
      turns: [
        { role: 'user', content: 'My coffee order is an oat flat white.' },
        { role: 'assistant', content: 'Noted, an oat flat white.' },
      ],
    },
  ],
} as BenchCase;

describe('a driver case whose setup fails', () => {
  let tmp: string;
  let stub: OpenAiStub;
  const saved: Record<string, string | undefined> = {};

  const contextOf = (overrides: Partial<RunConfig> = {}, scratchDir = path.join(tmp, 'scratch')): BenchContext =>
    ({
      config: resolveRunConfig({
        reader: 'gpt-4o-mini',
        memoryMode: 'full-cognitive',
        replayMode: 'observe',
        driver: 'souled',
        embedderModel: 'text-embedding-3-small',
        ...overrides,
      } as RunConfig),
      costTracker: new CostTracker(),
      cache: new Cache(path.join(tmp, 'cache')),
      dataDir: path.join(tmp, 'data'),
      scratchDir,
    }) as unknown as BenchContext;
  const workspacesIn = async (dir: string): Promise<string[]> =>
    existsSync(dir) ? (await fs.readdir(dir)).filter((name) => name.startsWith('souled-')) : [];

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentos-bench-souled-setup-'));
    await fs.mkdir(path.join(tmp, 'scratch'), { recursive: true });
    stub = await startOpenAiStub(() => 'An oat flat white.');
    for (const name of ['OPENAI_API_KEY', 'OPENAI_BASE_URL']) saved[name] = process.env[name];
    process.env.OPENAI_API_KEY = 'stub-upstream-key';
    process.env.OPENAI_BASE_URL = stub.url;
    lib.calls.length = 0;
  });
  afterEach(async () => {
    await resetGmiDriver();
    await stub.close();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('reads a souledAgent() that refuses its options as a setup fault, and removes the workspace it made', async () => {
    lib.next = async () => {
      throw new TypeError('souledAgent: an option this release does not take');
    };
    const ctx = contextOf({ souledMode: 'legacy' });
    const error = await runSouledCase(CASE, ctx).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SetupFaultError);
    expect(lib.calls).toHaveLength(1);
    expect(await workspacesIn(ctx.scratchDir)).toEqual([]);
    expect(stub.chat).toHaveLength(0);
  });

  it('reads a workspace that cannot be made as a setup fault', async () => {
    // The run's scratch folder is gone: no case can make its workspace there.
    const ctx = contextOf({ souledMode: 'gmi' }, path.join(tmp, 'no-such-folder'));
    const error = await runSouledCase(CASE, ctx).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SetupFaultError);
    expect(lib.calls).toHaveLength(0);
    expect(stub.chat).toHaveLength(0);
  });

  it('reads a soul the library could not load, or a plain agent in its place, as a setup fault, and removes the workspace', async () => {
    lib.next = async () => {
      throw Object.assign(new Error('the soul could not be read'), { name: 'SoulLoadError' });
    };
    const unread = contextOf({ souledMode: 'gmi' });
    const unreadError = await runSouledCase(CASE, unread).catch((err: unknown) => err);
    expect(unreadError).toBeInstanceOf(SetupFaultError);
    expect((unreadError as Error).message).toMatch(/SoulLoadError/);
    expect(await workspacesIn(unread.scratchDir)).toEqual([]);

    let closed = 0;
    lib.next = async () => ({
      session: () => {
        throw new Error('a plain agent is never asked anything');
      },
      close: async () => {
        closed += 1;
      },
    });
    const plain = contextOf({ souledMode: 'gmi-memory' });
    const plainError = await runSouledCase(CASE, plain).catch((err: unknown) => err);
    expect(plainError).toBeInstanceOf(SetupFaultError);
    expect((plainError as Error).message).toMatch(/plain agent/);
    expect(closed).toBeGreaterThan(0);
    expect(await workspacesIn(plain.scratchDir)).toEqual([]);
    expect(stub.chat).toHaveLength(0);
  });

  it("keeps the case's own error when the agent's close() rejects after it", async () => {
    const fault = new SetupFaultError('the provider refused the key (HTTP 403)');
    const ctx = contextOf({ driver: 'gmi', embedderModel: undefined });
    const error = await runDriverCase(CASE, ctx, {
      driver: 'gmi',
      driverVersion: 'test',
      embeds: false,
      usesStore: false,
      forwardsAt: true,
      build: async () => ({
        session: () => ({
          send: async () => {
            throw fault;
          },
          clear: () => undefined,
        }),
        close: async () => {
          throw new Error('close failed');
        },
      }),
    }).catch((err: unknown) => err);
    expect(error).toBe(fault);
  });

  it('reads an agent that cannot be built as a setup fault under every driver', async () => {
    const ctx = contextOf({ driver: 'gmi', embedderModel: undefined });
    const error = await runDriverCase(CASE, ctx, {
      driver: 'gmi',
      driverVersion: 'test',
      embeds: false,
      usesStore: false,
      forwardsAt: true,
      build: async () => {
        throw new TypeError('agent: an option this release does not take');
      },
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SetupFaultError);
    expect(stub.chat).toHaveLength(0);
  });

  it('fails a case whose memory failed to write a filed side, rather than scoring it on a haystack missing that side', async () => {
    const ctx = contextOf({ driver: 'gmi', embedderModel: undefined });
    let asked = false;
    const error = await runDriverCase(CASE, ctx, {
      driver: 'gmi',
      driverVersion: 'test',
      embeds: false,
      usesStore: false,
      forwardsAt: true,
      asking: () => {
        asked = true;
      },
      build: async () => ({
        session: () => ({
          send: async () => ({
            text: 'Noted.',
            usage: { promptTokens: 0, completionTokens: 0 },
            memoryWrite: Promise.resolve({
              entries: [
                { role: 'user', outcome: 'failed', errorName: 'SqliteError' },
                { role: 'assistant', outcome: 'written', traceId: 't-1' },
              ],
            }),
          }),
          clear: () => undefined,
        }),
        close: async () => undefined,
      }),
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/^--driver gmi: .*1 filed side .*failed to write/);
    expect(asked).toBe(false);
  });

  it('names the souled driver when it refuses an embedder', async () => {
    const ctx = contextOf({ souledMode: 'gmi-memory', embedderModel: 'voyage-3' });
    const error = await runSouledCase(CASE, ctx).catch((err: unknown) => err);
    expect((error as Error).message).toMatch(/^--driver souled: /);
    expect(lib.calls).toHaveLength(0);
  });

  it("refuses a souled run on a release older than the souledAgent() the driver was written against", () => {
    expect(souledAgentosProblem('0.19.3')).toMatch(/0\.21\.7 or newer/);
    expect(souledAgentosProblem('0.21.6')).toMatch(/the installed release is 0\.21\.6/);
    expect(souledAgentosProblem('0.21.7')).toBeNull();
    expect(souledAgentosProblem('0.21.8')).toBeNull();
  });

  it('passes premiseGuard: false to souledAgent when premiseGuardrail is falsy', async () => {
    lib.next = async () => ({
      memory: {},
      session: () => ({
        send: async () => ({
          text: 'An oat flat white.',
          usage: { promptTokens: 10, completionTokens: 5 },
          memoryWrite: Promise.resolve({ entries: [] }),
        }),
        clear: () => undefined,
      }),
      close: async () => undefined,
    });
    const ctx = contextOf({ souledMode: 'gmi-memory' });
    await runSouledCase(CASE, ctx).catch(() => undefined);
    expect(lib.calls).toHaveLength(1);
    expect(lib.calls[0]?.premiseGuard).toBe(false);
    expect(lib.calls[0]?.extensions).toBeUndefined();
  });

  it('passes premiseGuard: false alongside explicit guardrail extensions when premiseGuardrail is true', async () => {
    lib.next = async () => ({
      memory: {},
      session: () => ({
        send: async () => ({
          text: 'An oat flat white.',
          usage: { promptTokens: 10, completionTokens: 5 },
          memoryWrite: Promise.resolve({ entries: [] }),
        }),
        clear: () => undefined,
      }),
      close: async () => undefined,
    });
    const ctx = contextOf({ souledMode: 'gmi-memory', premiseGuardrail: true });
    await runSouledCase(CASE, ctx).catch(() => undefined);
    expect(lib.calls).toHaveLength(1);
    expect(lib.calls[0]?.premiseGuard).toBe(false);
    const exts = lib.calls[0]?.extensions as { packs?: unknown[] } | undefined;
    expect(exts?.packs).toHaveLength(1);
  });
});
