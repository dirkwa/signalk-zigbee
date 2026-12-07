import type { ServerAPI } from "@signalk/server-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyDefaults, type NetworkConfig } from "../src/config.js";
import { ZigbeeRunner } from "../src/runner.js";
import {
  describeDelay,
  MAX_EXIT_RETRY_MS,
  START_RETRY_MS,
  startRetryDelayMs,
} from "../src/stack.js";

interface Run {
  net: NetworkConfig;
  phase: string;
  serialPort?: string;
  message?: string;
  startFailures?: number;
  startRetry?: ReturnType<typeof setTimeout>;
}

/** The runner internals the espOS start path reads. */
interface Internals {
  running: boolean;
  settings: ReturnType<typeof applyDefaults>;
  abort: AbortController;
  manager: object;
  mount: object;
  discovery: {
    resolve: () => Promise<string | undefined>;
    list: () => [];
    stop: () => void;
  };
  runs: Map<string, Run>;
  esposChain: Promise<void>;
  startNetwork: (
    net: NetworkConfig,
    access: { serialPort: string },
  ) => Promise<void>;
  reconcileEspos: (signal: AbortSignal) => Promise<void>;
  stop: () => Promise<void>;
}

describe("failed espOS start", () => {
  let runner: Internals;
  let run: Run;
  let outcomes: ("error" | "running")[];
  let starts: number;
  /** Whether a start gets as far as recording the coordinator address. */
  let recordsAddress: boolean;

  beforeEach(() => {
    vi.useFakeTimers();
    const app = {
      debug: () => undefined,
      error: () => undefined,
      setPluginStatus: () => undefined,
      setPluginError: () => undefined,
    } as unknown as ServerAPI;
    runner = new ZigbeeRunner(app) as unknown as Internals;
    const settings = applyDefaults({
      networks: [{ id: "main", coordinator: "espos", esposAddress: "a1b2" }],
    });
    run = { net: settings.networks[0]!, phase: "starting" };
    outcomes = [];
    starts = 0;
    recordsAddress = true;
    Object.assign(runner, {
      running: true,
      settings,
      abort: new AbortController(),
      manager: {},
      mount: {},
      discovery: {
        resolve: () => Promise.resolve("tcp://192.168.1.40:6638"),
        list: () => [],
        stop: () => undefined,
      },
    });
    runner.runs.set("main", run);
    vi.spyOn(runner, "startNetwork").mockImplementation((_net, access) => {
      starts++;
      // As startNetwork does before the container start that may fail.
      if (recordsAddress) run.serialPort = access.serialPort;
      const outcome = outcomes.shift() ?? "error";
      run.phase = outcome;
      run.message = outcome === "error" ? "pull failed" : undefined;
      return Promise.resolve();
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Lets the timer's reconcile, queued on the espOS chain, run. */
  async function settle(): Promise<void> {
    for (let i = 0; i < 10; i++) await Promise.resolve();
    await runner.esposChain;
  }

  it("is tried again with growing waits until it works", async () => {
    outcomes = ["error", "error", "running"];
    await runner.reconcileEspos(runner.abort.signal);
    expect(starts).toBe(1);
    expect(run.message).toBe("pull failed; trying again in 30 s");

    await vi.advanceTimersByTimeAsync(START_RETRY_MS - 1);
    expect(starts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(starts).toBe(2);
    expect(run.message).toBe("pull failed; trying again in 1 min");

    await vi.advanceTimersByTimeAsync(2 * START_RETRY_MS);
    await settle();
    expect(starts).toBe(3);
    expect(run.phase).toBe("running");
    expect(run.startFailures).toBe(0);
    expect(run.startRetry).toBeUndefined();

    await vi.advanceTimersByTimeAsync(MAX_EXIT_RETRY_MS);
    await settle();
    expect(starts).toBe(3);
  });

  it("does not cut a failed network's wait short for another reason", async () => {
    await runner.reconcileEspos(runner.abort.signal);
    expect(starts).toBe(1);
    // Another network's timer or an mDNS announcement of the same address.
    await vi.advanceTimersByTimeAsync(START_RETRY_MS / 2);
    await runner.reconcileEspos(runner.abort.signal);
    expect(starts).toBe(1);
    expect(run.message).toBe("pull failed; trying again in 30 s");
    // A new address is tried at once.
    runner.discovery.resolve = () => Promise.resolve("tcp://192.168.1.41:6638");
    await runner.reconcileEspos(runner.abort.signal);
    expect(starts).toBe(2);
  });

  it("keeps trying when a hostname does not resolve for a while", async () => {
    await runner.reconcileEspos(runner.abort.signal);
    runner.discovery.resolve = () => Promise.resolve(undefined);
    await vi.advanceTimersByTimeAsync(START_RETRY_MS);
    await settle();
    expect(starts).toBe(1);
    expect(run.startRetry).toBeDefined();
    expect(run.message).toBe("pull failed; trying again in 1 min");
    runner.discovery.resolve = () => Promise.resolve("tcp://192.168.1.40:6638");
    await vi.advanceTimersByTimeAsync(2 * START_RETRY_MS);
    await settle();
    expect(starts).toBe(2);
  });

  it("keeps its wait and its timer when a start fails before the container", async () => {
    // The data directory could not be prepared: no address recorded.
    recordsAddress = false;
    await runner.reconcileEspos(runner.abort.signal);
    await vi.advanceTimersByTimeAsync(START_RETRY_MS / 2);
    await runner.reconcileEspos(runner.abort.signal);
    expect(starts).toBe(1);
    runner.discovery.resolve = () => Promise.resolve(undefined);
    await vi.advanceTimersByTimeAsync(START_RETRY_MS / 2);
    await settle();
    expect(run.phase).toBe("error");
    expect(run.startRetry).toBeDefined();
  });

  it("does not try again after the plugin stopped and started anew", async () => {
    await runner.reconcileEspos(runner.abort.signal);
    await runner.stop();
    Object.assign(runner, { running: true, abort: new AbortController() });
    await vi.advanceTimersByTimeAsync(START_RETRY_MS);
    await settle();
    expect(starts).toBe(1);
  });

  it("stops trying once the plugin stops", async () => {
    await runner.reconcileEspos(runner.abort.signal);
    expect(run.startRetry).toBeDefined();
    runner.abort.abort();
    await vi.advanceTimersByTimeAsync(START_RETRY_MS);
    await settle();
    expect(starts).toBe(1);
  });
});

describe("startRetryDelayMs", () => {
  it("doubles from 30 s up to 15 min", () => {
    expect(startRetryDelayMs(1)).toBe(30_000);
    expect(startRetryDelayMs(2)).toBe(60_000);
    expect(startRetryDelayMs(3)).toBe(120_000);
    expect(startRetryDelayMs(6)).toBe(MAX_EXIT_RETRY_MS);
    expect(startRetryDelayMs(40)).toBe(MAX_EXIT_RETRY_MS);
  });

  it("reads as seconds or minutes", () => {
    expect(describeDelay(30_000)).toBe("30 s");
    expect(describeDelay(120_000)).toBe("2 min");
  });
});
